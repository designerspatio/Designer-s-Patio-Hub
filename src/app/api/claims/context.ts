import { mayManageClaims } from "../../claims";
import { HttpError, hubContext } from "../hubContext";

export { HttpError };

const forbidden = "Claims are limited to warranty and management accounts.";

export async function claimsContext(request: Request, manage = true) {
  const context = await hubContext(request, {
    signIn: "Sign in to manage warranty claims.",
    storage: "Claims storage is not configured.",
    forbidden,
  });
  if (manage && !mayManageClaims(context.profile)) throw new HttpError(forbidden, 403);
  return context;
}
