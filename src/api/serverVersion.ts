// Version del server (ServerInfoManager de Android): rango de MAJOR compatible y "al menos X.Y.Z".

// La API HTTP es la misma en 2.x y 3.x (3.0.0 solo cambio la linea de comandos)
export const MIN_SUPPORTED_MAJOR: number = 2, MAX_SUPPORTED_MAJOR: number = 3;

/** "2.x–3.x" (o "2.x" si el rango es de uno). */
export const supportedRangeLabel = () =>
  MIN_SUPPORTED_MAJOR === MAX_SUPPORTED_MAJOR ? `${MIN_SUPPORTED_MAJOR}.x` : `${MIN_SUPPORTED_MAJOR}.x–${MAX_SUPPORTED_MAJOR}.x`;

/** MAJOR fuera del rango. Version desconocida o ilegible = false. */
export function isIncompatible(v: string | null | undefined): boolean {
  const major = Number.parseInt((v ?? '').trim().split('.')[0], 10);
  return Number.isFinite(major) && (major < MIN_SUPPORTED_MAJOR || major > MAX_SUPPORTED_MAJOR);
}

/** Comparacion numerica de MAJOR.MINOR.PATCH (lo que falte cuenta 0). Desconocida o ilegible = false. */
export function versionAtLeast(v: string | null | undefined, major: number, minor: number, patch: number): boolean {
  if (!v || !v.trim()) return false;
  const parts = v.trim().split(/[.\-+]/), want = [major, minor, patch];
  for (let i = 0; i < 3; i++) {
    const s = parts[i] ?? '0';
    if (!/^\d+$/.test(s)) return false;
    const have = Number(s);
    if (have !== want[i]) return have > want[i];
  }
  return true;
}

/** El server separa el trombon (3.2.0). */
export const supportsTrombone = (v: string | null | undefined) => versionAtLeast(v, 3, 2, 0);
export const supportsStrings = (v: string | null | undefined) => versionAtLeast(v, 3, 3, 0);
