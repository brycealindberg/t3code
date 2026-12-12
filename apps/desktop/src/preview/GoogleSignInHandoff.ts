const GOOGLE_ACCOUNTS_ORIGIN = "https://accounts.google.com";
const OAUTH_PATH = /^\/(?:o\/oauth2\/(?:v2\/)?auth|signin\/oauth)(?:\/|$)/;

const googleAccountsUrl = (rawUrl: string | null): URL | null => {
  const url = rawUrl === null ? null : URL.parse(rawUrl);
  return url?.origin === GOOGLE_ACCOUNTS_ORIGIN && url.username === "" && url.password === ""
    ? url
    : null;
};

const isLoopbackUrl = (rawUrl: string): boolean => {
  const url = URL.parse(rawUrl);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) return false;
  const host = url.hostname;
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  );
};

/**
 * The URL to open in the system browser instead of the preview, or null to load it here. Google
 * refuses OAuth here under any User-Agent (pingdotgg/t3code#45730); plain account sign-in works,
 * so only OAuth requests hand off, direct or as a sign-in page's `continue`.
 */
export const googleSignInHandoffUrl = (rawUrl: string, tunnelled: boolean): string | null => {
  const url = googleAccountsUrl(rawUrl);
  if (url === null) return null;
  const oauth = OAUTH_PATH.test(url.pathname)
    ? url
    : googleAccountsUrl(url.searchParams.get("continue"));
  if (oauth === null || !OAUTH_PATH.test(oauth.pathname)) return null;
  if (tunnelled) {
    // A tunnelled tab's loopback is the remote environment's, which the system browser cannot
    // reach. Mid-flow pages carry no redirect_uri; they follow a start that already stayed here.
    const redirect = oauth.searchParams.get("redirect_uri") ?? url.searchParams.get("redirect_uri");
    if (redirect === null || isLoopbackUrl(redirect)) return null;
  }
  return url.href;
};
