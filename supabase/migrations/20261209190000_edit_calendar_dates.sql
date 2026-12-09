ALTER TABLE public.hub_time_off ADD COLUMN pending_date_edit jsonb;

CREATE OR REPLACE FUNCTION public.hub_calendar_action(
  actor uuid, action text, args jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  geneva constant uuid := '17b37a5d-1774-46fe-ae3a-b3ce76671e02';
  request_id uuid := (args->>'id')::uuid;
  employee uuid := (args->>'employee_id')::uuid;
  first_day date := (args->>'start_date')::date;
  last_day date := (args->>'end_date')::date;
  portion text := coalesce(args->>'day_portion', 'full');
  allowance numeric := (args->>'days')::numeric;
  pto_days numeric;
  used_days numeric;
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
    INSERT INTO public.hub_time_off (employee_id, start_date, end_date, use_pto, reason, day_portion)
      VALUES (actor, first_day, last_day, (args->>'use_pto')::boolean, btrim(args->>'reason'), portion)
      RETURNING * INTO item;
    RETURN to_jsonb(item);
  ELSIF action = 'blackout_add' THEN
    INSERT INTO public.hub_calendar_blackouts (start_date, end_date, label)
      VALUES (first_day, last_day, btrim(args->>'label'));
    RETURN '{}'::jsonb;
  ELSIF action = 'blackout_edit' THEN
    UPDATE public.hub_calendar_blackouts SET start_date = first_day, end_date = last_day, label = btrim(args->>'label')
      WHERE id = request_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Blackout date not found.'; END IF;
    RETURN '{}'::jsonb;
  ELSIF action = 'blackout_remove' THEN
    DELETE FROM public.hub_calendar_blackouts WHERE id = request_id;
    RETURN '{}'::jsonb;
  ELSIF action = 'allowance' THEN
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = employee AND active = true) THEN
      RAISE EXCEPTION 'Select an active employee.';
    END IF;
    SELECT coalesce(sum(greatest(charged_days, coalesce((pending_date_edit->>'charged_days')::numeric, 0))), 0) INTO used_days FROM public.hub_time_off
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
  ELSIF (action = 'approve' AND item.status = 'pending')
    OR (action = 'edit_dates' AND item.status = 'approved' AND item.pending_date_edit IS NULL) THEN
    IF action = 'approve' THEN
      first_day := item.start_date;
      last_day := item.end_date;
    ELSIF (args->>'original_start')::date IS DISTINCT FROM item.start_date
      OR (args->>'original_end')::date IS DISTINCT FROM item.end_date THEN
      RAISE EXCEPTION 'These dates have changed. Refresh before editing this request.';
    END IF;
    IF first_day IS NULL OR last_day IS NULL OR last_day - first_day NOT BETWEEN 0 AND 365
      OR (item.day_portion <> 'full' AND first_day <> last_day) THEN
      RAISE EXCEPTION 'Enter a valid date range. A half day must use a single date.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.hub_calendar_blackouts
      WHERE start_date <= last_day AND end_date >= first_day) THEN
      RAISE EXCEPTION 'This request overlaps a blackout date.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.hub_time_off
      WHERE id <> request_id AND employee_id = item.employee_id AND status IN ('approving', 'approved', 'reversing')
      AND (day_portion = 'full' OR item.day_portion = 'full' OR day_portion = item.day_portion)
      AND ((start_date <= last_day AND end_date >= first_day)
        OR ((pending_date_edit->>'start_date')::date <= last_day AND (pending_date_edit->>'end_date')::date >= first_day))) THEN
      RAISE EXCEPTION 'This employee already has approved or syncing time off in that range.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.hub_time_off
      WHERE id <> request_id AND calendar_id = args->>'calendar_id' AND status IN ('approving', 'approved', 'reversing')
      AND ((start_date <= last_day AND end_date >= first_day
        AND NOT coalesce((args->'seen_requests') ? id::text, false))
        OR ((pending_date_edit->>'start_date')::date <= last_day AND (pending_date_edit->>'end_date')::date >= first_day))) THEN
      RAISE EXCEPTION 'Another time-off decision overlaps these dates. Refresh and review the calendar again.';
    END IF;
    SELECT count(*) * CASE WHEN item.day_portion = 'full' THEN 1 ELSE 0.5 END INTO pto_days
      FROM generate_series(0, last_day - first_day) AS offset_day
      WHERE item.use_pto AND extract(isodow FROM first_day + offset_day) <= 5;
    IF item.use_pto AND pto_days = 0 THEN RAISE EXCEPTION 'A PTO request must include at least one weekday.'; END IF;
    SELECT coalesce(sum(greatest(charged_days, coalesce((pending_date_edit->>'charged_days')::numeric, 0))), 0)
      INTO used_days FROM public.hub_time_off
      WHERE id <> request_id AND employee_id = item.employee_id AND status IN ('approving', 'approved', 'reversing');
    IF pto_days > 0 AND pto_days + used_days > coalesce(
      (SELECT days FROM public.hub_pto_allowances WHERE employee_id = item.employee_id), 0
    ) THEN RAISE EXCEPTION 'This employee has insufficient PTO.'; END IF;
    IF action = 'edit_dates' THEN
      UPDATE public.hub_time_off SET pending_date_edit = jsonb_build_object(
        'start_date', first_day, 'end_date', last_day, 'charged_days', pto_days
      ), sync_until = clock_timestamp() + interval '90 seconds' WHERE id = request_id;
    ELSE
      UPDATE public.hub_time_off SET status = 'approving', charged_days = pto_days,
        calendar_id = args->>'calendar_id', decision_by = actor, decision_at = now(),
        sync_until = clock_timestamp() + interval '90 seconds' WHERE id = request_id;
    END IF;
  ELSIF action = 'reverse' AND item.status = 'approved' AND item.pending_date_edit IS NULL THEN
    UPDATE public.hub_time_off SET status = 'reversing', sync_until = clock_timestamp() + interval '90 seconds'
      WHERE id = request_id;
  ELSIF action = 'retry' AND (item.status IN ('approving', 'reversing') OR item.pending_date_edit IS NOT NULL)
    AND (item.sync_until IS NULL OR item.sync_until < clock_timestamp()) THEN
    UPDATE public.hub_time_off SET sync_until = clock_timestamp() + interval '90 seconds' WHERE id = request_id;
  ELSIF action IN ('sync_complete', 'sync_failed') AND (item.status IN ('approving', 'reversing') OR item.pending_date_edit IS NOT NULL)
    AND item.sync_until = (args->>'sync_until')::timestamptz THEN
    IF item.pending_date_edit IS NOT NULL AND action = 'sync_complete' THEN
      UPDATE public.hub_time_off SET start_date = (pending_date_edit->>'start_date')::date,
        end_date = (pending_date_edit->>'end_date')::date,
        charged_days = (pending_date_edit->>'charged_days')::numeric, pending_date_edit = NULL,
        sync_until = NULL WHERE id = request_id;
    ELSE
    UPDATE public.hub_time_off SET sync_until = NULL,
      status = CASE
        WHEN action = 'sync_failed' THEN item.status
        WHEN item.status = 'approving' THEN 'approved'
        ELSE 'reversed'
      END
      WHERE id = request_id;
    END IF;
  ELSE
    RAISE EXCEPTION 'This action is unavailable for the current request status. Refresh and try again.';
  END IF;

  SELECT * INTO item FROM public.hub_time_off WHERE id = request_id;
  RETURN to_jsonb(item);
END;
$$;
