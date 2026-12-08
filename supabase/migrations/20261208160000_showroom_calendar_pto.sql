CREATE TABLE public.hub_pto_allowances (
  employee_id uuid PRIMARY KEY REFERENCES public.profiles(id),
  days integer NOT NULL CHECK (days BETWEEN 0 AND 365)
);

CREATE TABLE public.hub_calendar_blackouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  start_date date NOT NULL,
  end_date date NOT NULL CHECK (end_date >= start_date),
  label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120)
);

CREATE TABLE public.hub_time_off (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.profiles(id),
  start_date date NOT NULL,
  end_date date NOT NULL CHECK (end_date - start_date BETWEEN 0 AND 365),
  use_pto boolean NOT NULL,
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending', 'withdrawn', 'declined', 'approving', 'approved', 'reversing', 'reversed')),
  charged_days integer NOT NULL DEFAULT 0 CHECK (charged_days >= 0),
  calendar_id text,
  sync_until timestamptz,
  decision_by uuid REFERENCES public.profiles(id),
  decision_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX hub_time_off_employee ON public.hub_time_off (employee_id, created_at DESC);

ALTER TABLE public.hub_pto_allowances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hub_calendar_blackouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hub_time_off ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hub_pto_allowances, public.hub_calendar_blackouts, public.hub_time_off
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.hub_pto_allowances, public.hub_calendar_blackouts, public.hub_time_off TO service_role;

CREATE FUNCTION public.hub_calendar_action(
  actor uuid, action text, args jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  geneva constant uuid := '17b37a5d-1774-46fe-ae3a-b3ce76671e02';
  request_id uuid := (args->>'id')::uuid;
  employee uuid := (args->>'employee_id')::uuid;
  first_day date := (args->>'start_date')::date;
  last_day date := (args->>'end_date')::date;
  allowance integer := (args->>'days')::integer;
  pto_days integer;
  used_days integer;
  item public.hub_time_off%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = actor AND active = true) THEN
    RAISE EXCEPTION 'An active Hub account is required.';
  END IF;
  IF action NOT IN ('submit', 'withdraw') AND actor IS DISTINCT FROM geneva THEN
    RAISE EXCEPTION 'Only Geneva can manage time off.';
  END IF;

  -- Serialize decisions with allowance and blackout edits.
  PERFORM pg_advisory_xact_lock(78134426);

  IF action = 'submit' THEN
    IF (args->>'use_pto')::boolean AND NOT EXISTS (
      SELECT 1 FROM generate_series(0, last_day - first_day) AS offset_day
      WHERE extract(isodow FROM first_day + offset_day) <= 5
    ) THEN
      RAISE EXCEPTION 'A PTO request must include at least one weekday.';
    END IF;
    INSERT INTO public.hub_time_off (employee_id, start_date, end_date, use_pto, reason)
      VALUES (actor, first_day, last_day, (args->>'use_pto')::boolean, btrim(args->>'reason'))
      RETURNING * INTO item;
    RETURN to_jsonb(item);
  ELSIF action = 'blackout_add' THEN
    INSERT INTO public.hub_calendar_blackouts (start_date, end_date, label)
      VALUES (first_day, last_day, btrim(args->>'label'));
    RETURN '{}'::jsonb;
  ELSIF action = 'blackout_remove' THEN
    DELETE FROM public.hub_calendar_blackouts WHERE id = request_id;
    RETURN '{}'::jsonb;
  ELSIF action = 'allowance' THEN
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = employee AND active = true) THEN
      RAISE EXCEPTION 'Select an active employee.';
    END IF;
    SELECT coalesce(sum(charged_days), 0) INTO used_days FROM public.hub_time_off
      WHERE employee_id = employee AND status IN ('approving', 'approved', 'reversing');
    IF allowance < used_days THEN RAISE EXCEPTION 'Total PTO cannot be lower than PTO already reserved or used.'; END IF;
    INSERT INTO public.hub_pto_allowances VALUES (employee, allowance)
      ON CONFLICT (employee_id) DO UPDATE SET days = excluded.days;
    RETURN '{}'::jsonb;
  END IF;

  SELECT * INTO item FROM public.hub_time_off WHERE id = request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Time-off request not found.'; END IF;

  IF action = 'withdraw' AND item.employee_id = actor AND item.status = 'pending' THEN
    UPDATE public.hub_time_off SET status = 'withdrawn' WHERE id = request_id;
  ELSIF action = 'decline' AND item.status = 'pending' THEN
    UPDATE public.hub_time_off SET status = 'declined', decision_by = actor, decision_at = now()
      WHERE id = request_id;
  ELSIF action = 'approve' AND item.status = 'pending' THEN
    IF EXISTS (SELECT 1 FROM public.hub_calendar_blackouts
      WHERE start_date <= item.end_date AND end_date >= item.start_date) THEN
      RAISE EXCEPTION 'This request overlaps a blackout date.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.hub_time_off
      WHERE employee_id = item.employee_id AND status IN ('approving', 'approved', 'reversing')
      AND start_date <= item.end_date AND end_date >= item.start_date) THEN
      RAISE EXCEPTION 'This employee already has approved or syncing time off in that range.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.hub_time_off
      WHERE calendar_id = args->>'calendar_id' AND status IN ('approving', 'approved', 'reversing')
      AND start_date <= item.end_date AND end_date >= item.start_date
      AND NOT coalesce((args->'seen_requests') ? id::text, false)) THEN
      RAISE EXCEPTION 'Another time-off decision overlaps these dates. Refresh and review the calendar again.';
    END IF;
    SELECT count(*) INTO pto_days FROM generate_series(0, item.end_date - item.start_date) AS offset_day
      WHERE item.use_pto AND extract(isodow FROM item.start_date + offset_day) <= 5;
    SELECT coalesce(sum(charged_days), 0) INTO used_days FROM public.hub_time_off
      WHERE employee_id = item.employee_id AND status IN ('approving', 'approved', 'reversing');
    IF pto_days > 0 AND pto_days + used_days > coalesce(
      (SELECT days FROM public.hub_pto_allowances WHERE employee_id = item.employee_id), 0
    ) THEN RAISE EXCEPTION 'This employee has insufficient PTO.'; END IF;
    UPDATE public.hub_time_off SET status = 'approving', charged_days = pto_days,
      calendar_id = args->>'calendar_id', decision_by = actor, decision_at = now(),
      sync_until = clock_timestamp() + interval '90 seconds' WHERE id = request_id;
  ELSIF action = 'reverse' AND item.status = 'approved' THEN
    UPDATE public.hub_time_off SET status = 'reversing', sync_until = clock_timestamp() + interval '90 seconds'
      WHERE id = request_id;
  ELSIF action = 'retry' AND item.status IN ('approving', 'reversing')
    AND (item.sync_until IS NULL OR item.sync_until < clock_timestamp()) THEN
    UPDATE public.hub_time_off SET sync_until = clock_timestamp() + interval '90 seconds' WHERE id = request_id;
  ELSIF action IN ('sync_complete', 'sync_failed') AND item.status IN ('approving', 'reversing')
    AND item.sync_until = (args->>'sync_until')::timestamptz THEN
    UPDATE public.hub_time_off SET sync_until = NULL,
      status = CASE
        WHEN action = 'sync_failed' THEN item.status
        WHEN item.status = 'approving' THEN 'approved'
        ELSE 'reversed'
      END
      WHERE id = request_id;
  ELSE
    RAISE EXCEPTION 'This action is unavailable for the current request status. Refresh and try again.';
  END IF;

  SELECT * INTO item FROM public.hub_time_off WHERE id = request_id;
  RETURN to_jsonb(item);
END;
$$;
REVOKE ALL ON FUNCTION public.hub_calendar_action(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_calendar_action(uuid, text, jsonb) TO service_role;
