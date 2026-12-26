// WebAuthn in the browser without @simplewebauthn/browser (not a web dependency): Better Auth's
// passkey plugin speaks the JSON forms of the WebAuthn options and credentials (base64url for
// every binary field), which the browser API takes and gives as ArrayBuffers.

export type JsonRecord = Record<string, unknown>;

export function base64UrlToBuffer(value: string): ArrayBuffer {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

export function bufferToBase64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function descriptors(value: unknown): PublicKeyCredentialDescriptor[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(item => {
    const entry = item as JsonRecord;
    return {
      ...(entry as object),
      type: "public-key",
      id: base64UrlToBuffer(text(entry.id)),
    } as PublicKeyCredentialDescriptor;
  });
}

/** PublicKeyCredentialRequestOptionsJSON to the options of navigator.credentials.get. */
export function toRequestOptions(json: JsonRecord): PublicKeyCredentialRequestOptions {
  const allow = descriptors(json.allowCredentials);
  return {
    ...(json as object),
    challenge: base64UrlToBuffer(text(json.challenge)),
    ...(allow ? { allowCredentials: allow } : {}),
  } as PublicKeyCredentialRequestOptions;
}

/** PublicKeyCredentialCreationOptionsJSON to the options of navigator.credentials.create. */
export function toCreationOptions(json: JsonRecord): PublicKeyCredentialCreationOptions {
  const user = (json.user ?? {}) as JsonRecord;
  const exclude = descriptors(json.excludeCredentials);
  return {
    ...(json as object),
    challenge: base64UrlToBuffer(text(json.challenge)),
    user: { ...(user as object), id: base64UrlToBuffer(text(user.id)) },
    ...(exclude ? { excludeCredentials: exclude } : {}),
  } as PublicKeyCredentialCreationOptions;
}

/** A PublicKeyCredential to its JSON form (AuthenticationResponseJSON or RegistrationResponseJSON). */
export function credentialToJSON(credential: Credential): JsonRecord {
  const key = credential as PublicKeyCredential;
  const response = key.response as AuthenticatorAttestationResponse & AuthenticatorAssertionResponse;
  const encoded: JsonRecord = { clientDataJSON: bufferToBase64Url(response.clientDataJSON) };
  if (response.attestationObject) {
    encoded.attestationObject = bufferToBase64Url(response.attestationObject);
    if (typeof response.getTransports === "function") encoded.transports = response.getTransports();
  }
  if (response.authenticatorData) encoded.authenticatorData = bufferToBase64Url(response.authenticatorData);
  if (response.signature) encoded.signature = bufferToBase64Url(response.signature);
  if (response.userHandle) encoded.userHandle = bufferToBase64Url(response.userHandle);
  return {
    id: key.id,
    rawId: bufferToBase64Url(key.rawId),
    type: key.type,
    response: encoded,
    authenticatorAttachment: key.authenticatorAttachment ?? undefined,
    clientExtensionResults: typeof key.getClientExtensionResults === "function" ? key.getClientExtensionResults() : {},
  };
}
