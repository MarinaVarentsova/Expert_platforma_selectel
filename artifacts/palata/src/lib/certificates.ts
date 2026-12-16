
export type CertStatus =
  | "idle"
  | "verifying"
  | "verified"
  | "unavailable"
  | "not_found"
  | "expired"
  | "no_name"
  | "name_mismatch";

export interface CertResult {
  number: string;
  raw: string;
  status: CertStatus;
  validTo: string | null;
  directionIds: string[];
  directionNames: string[];
  expertName: string | null;
}

export function normalizeCertNumber(raw: string): string {
  return raw.replace(/^[№#]\s*/, "").replace(/\s+/g, " ").trim();
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Extract the numeric suffix used for DB lookup.
 * "PS 003755" → "003755"
 * "№ PS 003755" → "003755"
 * "PS003755" → "003755"
 * "003755" → "003755"
 */
function extractNumericId(raw: string): string {
  const compact = raw.replace(/\s+/g, "");
  const match = compact.match(/(\d+)$/);
  if (match) return match[1];
  return compact.replace(/\D/g, "");
}

export async function verifyCertificate(
  raw: string,
  allDirections: Array<{ id: string; name: string }>,
  fullName?: string,
): Promise<CertResult> {
  const normalized = normalizeCertNumber(raw);
  const base: CertResult = {
    number: normalized,
    raw,
    status: "idle",
    validTo: null,
    directionIds: [],
    directionNames: [],
    expertName: null,
  };

  if (!normalized) return base;

  // If no name provided at all — ask user to fill in the name field first
  if (!fullName || !fullName.trim()) {
    return { ...base, status: "no_name" };
  }

  const certId = extractNumericId(raw);
  if (!certId) return { ...base, status: "not_found" };

  type CertRow = {
    certificate_number: string;
    expert_full_name: string | null;
    specialty_code: string | null;
    valid_to: string | null;
    is_active: boolean;
  };

  let certs: CertRow[];
  try {
    const response = await (import.meta.env.VITE_PSE_LIVE === "1"
      ? fetch("/api/palata/check-expert",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({number:raw,full_name:fullName}),signal:AbortSignal.timeout(12000)})
      : fetch('/api/palata/certificates?cert_id='+encodeURIComponent(certId)));
    const data=await response.json();
    if(!response.ok || !data.success || !Array.isArray(data.rows)) return {...base,status:"unavailable"};
    certs=data.rows;
  } catch {return {...base,status:"unavailable"};}
  if (!certs.length) return {...base,status:"not_found"};

  const today = new Date().toISOString().slice(0, 10);

  const rows = certs;

  // Prefer active cert with valid_to >= today
  const cert =
    rows.find((c) => c.is_active && (!c.valid_to || c.valid_to >= today)) ??
    rows[0];

  if (!cert.is_active) {
    return { ...base, status: "not_found", expertName: cert.expert_full_name };
  }

  if (cert.valid_to && cert.valid_to < today) {
    return {
      ...base,
      status: "expired",
      validTo: cert.valid_to,
      expertName: cert.expert_full_name,
    };
  }

  // Check full name match
  if (
    cert.expert_full_name &&
    normalizeName(fullName.trim()) !== normalizeName(cert.expert_full_name)
  ) {
    return {
      ...base,
      status: "name_mismatch",
      expertName: cert.expert_full_name,
    };
  }

  const rawCodes: string[] = (cert.specialty_code ?? "")
    .split(/[,;]/)
    .map((s: string) => s.trim())
    .filter(Boolean);

  let directionIds: string[] = [];

  if (rawCodes.length > 0) {
    const scodesRes = await fetch(
      `/api/palata/specialty-codes?codes=${encodeURIComponent(rawCodes.join(","))}`,
    )
      .then(r => r.json())
      .catch(() => ({ success: false, rows: [] as { code: string; expertise_direction_id: string }[] }));

    if (!scodesRes.success) {
      console.warn("[certificates] palata_specialty_codes lookup failed, codes:", rawCodes);
    }

    directionIds = [
      ...new Set(
        ((scodesRes.rows ?? []) as { code: string; expertise_direction_id: string }[])
          .map(s => s.expertise_direction_id)
          .filter(Boolean),
      ),
    ];
  }

  if (directionIds.length === 0) {
    const fallback = allDirections.find((d) =>
      d.name.toLowerCase().includes("другие"),
    );
    if (fallback) directionIds = [fallback.id];
  }

  const directionNames = directionIds.map(
    (id) => allDirections.find((d) => d.id === id)?.name ?? id,
  );

  return {
    number: cert.certificate_number,
    raw,
    status: "verified",
    validTo: cert.valid_to,
    directionIds,
    directionNames,
    expertName: cert.expert_full_name,
  };
}

export function mergeDirectionIds(results: CertResult[]): string[] {
  return [...new Set(results.flatMap((r) => r.directionIds))];
}
