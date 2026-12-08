import { createClient } from "@supabase/supabase-js";

export class HttpError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export async function hubContext(request: Request, feature: { signIn: string; storage: string; forbidden: string }) {
  const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) throw new HttpError(feature.signIn, 401);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUBABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !service) throw new HttpError(feature.storage, 503);

  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const { data: { user }, error } = await createClient(url, key, options).auth.getUser(token);
  if (error || !user) throw new HttpError("Please sign in again.", 401);

  const admin = createClient(url, service, options);
  const { data: profile, error: profileError } = await admin.from("profiles")
    .select("id,display_name,role,active").eq("id", user.id).single();
  if (profileError || !profile || profile.active !== true) throw new HttpError(feature.forbidden, 403);
  return { admin, user, profile };
}
