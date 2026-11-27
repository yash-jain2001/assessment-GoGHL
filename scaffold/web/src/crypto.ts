const STORAGE_PREFIX = 'sb_e2ee_keypair_';

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export interface AgentKeyBundle {
  publicKeyJwk: JsonWebKey;
  privateKey: CryptoKey;
}

export async function getOrCreateAgentKeys(sub: string): Promise<AgentKeyBundle> {
  const storageKey = `${STORAGE_PREFIX}${sub}`;
  const raw = localStorage.getItem(storageKey);

  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { publicKeyJwk: JsonWebKey; privateKeyJwk: JsonWebKey };
      const privateKey = await crypto.subtle.importKey(
        'jwk',
        parsed.privateKeyJwk,
        { name: 'RSA-OAEP', hash: 'SHA-256' },
        false,
        ['decrypt']
      );
      return { publicKeyJwk: parsed.publicKeyJwk, privateKey };
    } catch {
      localStorage.removeItem(storageKey);
    }
  }

  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['encrypt', 'decrypt']
  );

  const [publicKeyJwk, privateKeyJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', pair.publicKey),
    crypto.subtle.exportKey('jwk', pair.privateKey),
  ]);

  localStorage.setItem(storageKey, JSON.stringify({ publicKeyJwk, privateKeyJwk }));
  return { publicKeyJwk, privateKey: pair.privateKey };
}

export async function encryptNoteForMembers(
  plaintext: string,
  memberPublicKeys: Array<{ sub: string; publicKeyJwk: JsonWebKey }>
): Promise<{ iv: string; ciphertext: string; wrappedKeys: Record<string, string> }> {
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const encoded = new TextEncoder().encode(plaintext);

  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dek, encoded);
  const rawDek = await crypto.subtle.exportKey('raw', dek);

  const wrappedKeys: Record<string, string> = {};
  await Promise.all(
    memberPublicKeys.map(async (member) => {
      const pub = await crypto.subtle.importKey(
        'jwk',
        member.publicKeyJwk,
        { name: 'RSA-OAEP', hash: 'SHA-256' },
        false,
        ['encrypt']
      );
      const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, rawDek);
      wrappedKeys[member.sub] = toBase64(wrapped);
    })
  );

  return {
    iv: toBase64(iv),
    ciphertext: toBase64(cipherBuf),
    wrappedKeys,
  };
}

export async function decryptNote(
  note: { iv: string; ciphertext: string; wrappedKeys: Record<string, string> },
  mySub: string,
  myPrivateKey: CryptoKey
): Promise<string | null> {
  const wrappedB64 = note.wrappedKeys[mySub];
  if (!wrappedB64) return null;

  try {
    const rawDek = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, myPrivateKey, fromBase64(wrappedB64));
    const dek = await crypto.subtle.importKey('raw', rawDek, { name: 'AES-GCM' }, false, ['decrypt']);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(note.iv) },
      dek,
      fromBase64(note.ciphertext)
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    return null;
  }
}
