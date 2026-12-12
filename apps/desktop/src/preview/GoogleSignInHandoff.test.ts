import { describe, expect, it } from "vite-plus/test";

import { googleSignInHandoffUrl } from "./GoogleSignInHandoff.ts";

const oauth = (redirectUri: string, path = "/o/oauth2/v2/auth") =>
  `https://accounts.google.com${path}?client_id=app&redirect_uri=${encodeURIComponent(redirectUri)}`;

describe("googleSignInHandoffUrl", () => {
  it("hands off Google's OAuth requests, direct or as a sign-in page's continue", () => {
    for (const url of [
      oauth("https://app.example.com/callback"),
      oauth("https://app.example.com/callback", "/o/oauth2/auth"),
      oauth("https://app.example.com/callback", "/o/oauth2/auth/oauthchooseaccount"),
      "https://accounts.google.com/signin/oauth/consent?authuser=0&part=abc",
      `https://accounts.google.com/v3/signin/identifier?continue=${encodeURIComponent(oauth("http://127.0.0.1:8085/"))}&flowName=WebLiteSignIn`,
      `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent("https://accounts.google.com/signin/oauth/id?part=abc")}`,
    ]) {
      expect(googleSignInHandoffUrl(url, false)).toBe(new URL(url).href);
    }
  });

  it("leaves plain sign-in, other hosts and look-alikes in the panel", () => {
    for (const url of [
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmyaccount.google.com%2F",
      "https://accounts.google.com/ServiceLogin",
      "https://accounts.google.com/o/oauth2/token",
      "https://accounts.google.com/o/oauth2/authorize",
      "http://accounts.google.com/o/oauth2/v2/auth?client_id=app",
      "https://accounts.google.com:8443/o/oauth2/v2/auth?client_id=app",
      "https://user:pass@accounts.google.com/o/oauth2/v2/auth?client_id=app",
      "https://accounts.google.com.evil.example/o/oauth2/v2/auth?client_id=app",
      "https://myaccount.google.com/not-supported",
      "https://example.com/o/oauth2/v2/auth",
      `https://accounts.google.com/v3/signin/identifier?continue=${encodeURIComponent("https://evil.example/o/oauth2/v2/auth")}`,
      "not a url",
    ]) {
      expect(googleSignInHandoffUrl(url, false)).toBeNull();
    }
  });

  it("hands off a local tab's loopback redirect, which the system browser reaches", () => {
    expect(googleSignInHandoffUrl(oauth("http://localhost:8085/"), false)).not.toBeNull();
    expect(googleSignInHandoffUrl(oauth("http://127.0.0.1:8085/"), false)).not.toBeNull();
  });

  it("keeps a tunnelled tab's loopback flow, whose loopback is the remote environment's", () => {
    for (const redirect of [
      "http://localhost:8085/",
      "http://127.0.0.1:8085/cb",
      "http://[::1]:8085/",
      "http://app.localhost:3000/",
    ]) {
      expect(googleSignInHandoffUrl(oauth(redirect), true)).toBeNull();
      const signIn = `https://accounts.google.com/v3/signin/identifier?continue=${encodeURIComponent(oauth(redirect))}`;
      expect(googleSignInHandoffUrl(signIn, true)).toBeNull();
    }
    // Mid-flow pages carry no redirect_uri and follow a start that stayed in the panel.
    expect(
      googleSignInHandoffUrl("https://accounts.google.com/signin/oauth/consent?part=abc", true),
    ).toBeNull();
    expect(googleSignInHandoffUrl(oauth("https://app.example.com/callback"), true)).not.toBeNull();
  });
});
