import { describe, expect, it } from "vitest";
import { parseChannel } from "./channel";

// The URL is the only channel a remote host always controls: Claude's web
// connectors take a URL and OAuth, and nothing in between. So the token may ride
// in the path — and the path still has to say which audience is calling.

describe("parseChannel", () => {
  it("reads a header-less deployment's token out of the path", () => {
    expect(parseChannel("/t/s3cret")).toEqual({ token: "s3cret", path: "" });
  });

  it("keeps the app channel distinguishable underneath the token", () => {
    expect(parseChannel("/t/s3cret/app")).toEqual({ token: "s3cret", path: "/app" });
  });

  it("leaves a plain URL untouched, so the header path is unchanged", () => {
    expect(parseChannel("/")).toEqual({ path: "" });
    expect(parseChannel("/app")).toEqual({ path: "/app" });
    expect(parseChannel(undefined)).toEqual({ path: "" });
  });

  it("ignores the query string and trailing slashes", () => {
    expect(parseChannel("/t/s3cret/app/?x=1")).toEqual({ token: "s3cret", path: "/app" });
    expect(parseChannel("/t/s3cret/")).toEqual({ token: "s3cret", path: "" });
  });

  it("treats an empty token segment as no token, never as a match", () => {
    expect(parseChannel("/t//app")).toEqual({ path: "/app" });
  });

  it("does not mistake a path that merely starts with t for a token", () => {
    expect(parseChannel("/tools")).toEqual({ path: "/tools" });
  });
});
