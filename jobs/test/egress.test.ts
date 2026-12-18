import type { Area } from "@nwplus/hotfix-targets";
import { expect, it } from "vitest";
import { egressHosts } from "../src/egress.ts";
import { apiTarget } from "./fixtures.ts";

// An apex like nwplus.io would let in every subdomain, prod's API included.
it("lists the area's own sites by name alone, and every other host with its subdomains", () => {
  const area: Area = {
    ...(apiTarget.areas[0] as Area),
    urls: { staging: "https://seminus.io", prod: "https://fonts.gstatic.com" },
  };
  const hosts = egressHosts(area, "https://bot.example.workers.dev");
  expect(hosts[0]).toBe("api.anthropic.com");
  expect(hosts).toContain("=seminus.io");
  expect(hosts).toContain("api.example.com");
  // Listed in egress already, so it keeps its subdomains and isn't listed twice.
  expect(hosts).toContain("fonts.gstatic.com");
  expect(hosts).not.toContain("=fonts.gstatic.com");
});
