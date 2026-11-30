const authMessages = {
  "auth/invalid-email": "Enter a valid email address.",
  "auth/invalid-credential": "The email or password is incorrect. Check them or reset your password.",
  "auth/wrong-password": "The email or password is incorrect. Check them or reset your password.",
  "auth/user-not-found": "The email or password is incorrect. Check them or reset your password.",
  "auth/user-disabled": "This account is disabled. Contact your workspace administrator.",
  "auth/too-many-requests": "Too many attempts. Wait a while before trying again.",
  "auth/network-request-failed": "Could not connect to sign-in. Check your internet connection and try again.",
  "auth/user-token-expired": "Your session has expired. Log out and log in again.",
  "auth/invalid-user-token": "Your session has expired. Log out and log in again.",
  "auth/operation-not-allowed": "Email sign-in is unavailable. Contact your workspace administrator.",
};

export function adminErrorMessage(error, fallback = "Could not sign in. Try again or contact your workspace administrator.") {
  if (Object.hasOwn(authMessages, error?.code)) return authMessages[error.code];
  if (typeof error?.code === "string" && error.code.startsWith("auth/")) return fallback;
  if (["AbortError", "TimeoutError"].includes(error?.name)) return "The server took too long to respond. Try again shortly.";
  if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message)) {
    return "Could not reach the server. Check your connection and that the backend is running.";
  }
  return error instanceof Error && error.message ? error.message : fallback;
}
