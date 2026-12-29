const KEY = "pentice.invite";

/**
 * The invite token of the link. A browser never sends the fragment (#) to a server.
 * The session storage keeps the token if the guest opens /q again in the same tab.
 */
export function readInviteToken(): string | null {
  const token = window.location.hash.slice(1);
  if (token === "") return sessionStorage.getItem(KEY);
  sessionStorage.setItem(KEY, token);
  return token;
}
