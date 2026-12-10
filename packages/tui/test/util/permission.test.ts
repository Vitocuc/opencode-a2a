import { expect, test } from "bun:test"
import { permissionPresentation } from "../../src/util/permission"

test("preserves permission roots and self-contained metadata", () => {
  expect(permissionPresentation({ action: "external_directory", resources: ["/*"] }).title).toBe(
    "Access external directory /",
  )
  expect(permissionPresentation({ action: "external_directory", resources: ["C:/*"] }).title).toBe(
    "Access external directory C:/",
  )
  expect(
    permissionPresentation({ action: "webfetch", resources: [], metadata: { url: "https://example.com" } }),
  ).toMatchObject({
    title: "WebFetch https://example.com",
    lines: ["URL: https://example.com"],
  })
  expect(permissionPresentation({ action: "websearch", resources: [], metadata: { query: "releases" } })).toMatchObject(
    {
      title: 'Web Search "releases"',
      lines: ["Query: releases"],
    },
  )
})

test("shows the card of an A2A agent the model proposes to add", () => {
  expect(
    permissionPresentation({
      action: "a2a_add",
      resources: ["https://agents.internal/translator"],
      metadata: {
        name: "translator",
        card: "Translator",
        url: "https://agents.internal/translator",
        endpoint: "https://agents.internal/translator/rpc",
        skills: ["Translate"],
        environment: ["A2A_TRANSLATOR_TOKEN"],
        auth: "bearer",
      },
    }),
  ).toEqual({
    icon: "+",
    title: "Add A2A agent translator",
    lines: [
      "Card name: Translator",
      "Card: https://agents.internal/translator",
      "Endpoint: https://agents.internal/translator/rpc",
      "Skills: Translate",
      "Authentication: bearer",
      "Set A2A_TRANSLATOR_TOKEN",
      "It will be added to your global config.",
    ],
  })
})

test("shows every value an A2A card put in the proposed authentication", () => {
  expect(
    permissionPresentation({
      action: "a2a_add",
      resources: ["https://agents.internal/sso"],
      metadata: {
        name: "sso",
        url: "https://agents.internal/sso",
        auth: "oauth2",
        details: ["Token URL: https://auth.internal/token", "Scopes: agent:call"],
        environment: ["A2A_SSO_CLIENT_ID", "A2A_SSO_CLIENT_SECRET"],
      },
    }).lines,
  ).toEqual([
    "Card: https://agents.internal/sso",
    "Authentication: oauth2",
    "Token URL: https://auth.internal/token",
    "Scopes: agent:call",
    "Set A2A_SSO_CLIENT_ID",
    "Set A2A_SSO_CLIENT_SECRET",
    "It will be added to your global config.",
  ])
})

test("names the authentication an A2A card asks for that OpenCode can't set up", () => {
  expect(
    permissionPresentation({
      action: "a2a_add",
      resources: ["https://agents.internal/sso"],
      metadata: { name: "sso", url: "https://agents.internal/sso", environment: [], unsupported: ["oidc"] },
    }).lines,
  ).toContain("Authentication it asks for but OpenCode can't set up: oidc")
})
