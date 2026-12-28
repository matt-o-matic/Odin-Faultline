import { describe, expect, it } from "vitest";
import {
  ClientMetadataError,
  ClientMetadataResolver,
  clientIdUrl,
  fetchPublicHttpsDocument,
  isPublicAddress,
  validateClientMetadata,
} from "./client-metadata.js";

const clientId = "https://chatgpt.example/oauth/client.json";
const document = {
  client_id: clientId,
  client_name: "Example",
  redirect_uris: ["https://chatgpt.example/connector/oauth/callback"],
  token_endpoint_auth_method: "none",
};

describe("client ID metadata documents", () => {
  it("accepts only HTTPS document URLs without credentials, query, fragment, or dot segments", () => {
    expect(clientIdUrl(clientId)?.href).toBe(clientId);
    for (const invalid of [
      "http://chatgpt.example/oauth/client.json",
      "https://chatgpt.example",
      "https://chatgpt.example/",
      "https://chatgpt.example/a/../client.json",
      "https://chatgpt.example/client.json#x",
      "https://chatgpt.example/client.json?x=1",
      "https://user:secret@chatgpt.example/client.json",
      "https://chatgpt.example:8443/client.json",
      "https://CHATGPT.example/client.json",
    ]) expect(clientIdUrl(invalid), invalid).toBeUndefined();
  });

  it("blocks private, loopback, link-local, and other non-public addresses", () => {
    for (const address of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
      "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
    ]) expect(isPublicAddress(address), address).toBe(false);
    for (const address of ["8.8.8.8", "104.18.32.47", "2606:4700::6810:84e5"]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });

  it("refuses non-HTTPS and private-address fetches before connecting", async () => {
    await expect(fetchPublicHttpsDocument(new URL("http://chatgpt.example/client.json")))
      .rejects.toBeInstanceOf(ClientMetadataError);
    await expect(fetchPublicHttpsDocument(new URL("https://127.0.0.1/client.json")))
      .rejects.toBeInstanceOf(ClientMetadataError);
    await expect(fetchPublicHttpsDocument(new URL("https://[::1]/client.json")))
      .rejects.toBeInstanceOf(ClientMetadataError);
    // DNS that resolves to loopback is refused by the pinned lookup.
    await expect(new ClientMetadataResolver().resolve("https://localhost/oauth/client.json"))
      .rejects.toThrow("could not be retrieved");
  });

  it("requires client_id to equal the URL, public-client auth, and valid redirects", () => {
    expect(validateClientMetadata(clientId, JSON.stringify(document)).redirectUris)
      .toEqual(document.redirect_uris);
    const invalid = (changes: Record<string, unknown>) =>
      () => validateClientMetadata(clientId, JSON.stringify({ ...document, ...changes }));
    expect(invalid({ client_id: "https://other.example/client.json" })).toThrow("must equal its URL");
    expect(invalid({ token_endpoint_auth_method: undefined })).toThrow("token_endpoint_auth_method");
    expect(invalid({ token_endpoint_auth_method: "private_key_jwt" })).toThrow("token_endpoint_auth_method");
    expect(invalid({ client_secret: "x" })).toThrow("client secret");
    expect(invalid({ redirect_uris: ["http://chatgpt.example/callback"] })).toThrow("redirect_uris");
    expect(invalid({ redirect_uris: [] })).toThrow("redirect_uris");
    expect(invalid({ grant_types: ["client_credentials"] })).toThrow("authorization_code");
    expect(() => validateClientMetadata(clientId, "not json")).toThrow("not valid JSON");
  });

  it("negotiates none when ChatGPT lists it beside a private_key_jwt preference", () => {
    // Shape of ChatGPT's live document: plural list includes "none", legacy singular is private_key_jwt.
    for (const field of ["token_endpoint_auth_methods", "token_endpoint_auth_methods_supported"]) {
      expect(validateClientMetadata(clientId, JSON.stringify({ ...document, token_endpoint_auth_method: "private_key_jwt",
        [field]: ["none", "private_key_jwt"] })).clientId).toBe(clientId);
    }
    expect(() => validateClientMetadata(clientId, JSON.stringify({ ...document, token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods: ["private_key_jwt"] }))).toThrow("token_endpoint_auth_method");
  });

  it("does not follow redirects and caches documents within their lifetime", async () => {
    let now = 0;
    const fetched: string[] = [];
    const redirecting = new ClientMetadataResolver({
      fetcher: async () => ({ status: 302, body: "" }),
    });
    await expect(redirecting.resolve(clientId)).rejects.toThrow("could not be retrieved");
    const resolver = new ClientMetadataResolver({
      now: () => now,
      fetcher: async (url) => {
        fetched.push(url.href);
        return { status: 200, contentType: "application/json", cacheControl: "max-age=120", body: JSON.stringify(document) };
      },
    });
    await resolver.resolve(clientId);
    await resolver.resolve(clientId);
    expect(fetched).toHaveLength(1);
    now = 121_000;
    await resolver.resolve(clientId);
    expect(fetched).toHaveLength(2);
    const html = new ClientMetadataResolver({
      fetcher: async () => ({ status: 200, contentType: "text/html", body: JSON.stringify(document) }),
    });
    await expect(html.resolve(clientId)).rejects.toThrow("must be JSON");
  });
});
