import { field, need, formats } from "./pilot-rules.js";

export function otherDirection(value, profile = false) {
  if (value == null || value === "") return "";
  need(
    typeof value === "string" && value.trim().length > 0,
    "Укажите название экспертизы в поле «Другое»",
    400,
  );
  return field(value, 240, 1, profile, profile ? "Другое направление экспертизы" : "");
}

// Read personal data only for the signed-in expert. Never include this object in directory rows.
export async function ownProfile(one, many, uid) {
  const account = await one(
    `SELECT u.full_name,u.email,u.phone,p.centrsudexpert_registry_number AS sro_number,p.experience_years,p.education,p.bio,
 coalesce(p.business_trip_ready,false) AS business_trip_ready,coalesce(p.accepts_requests,true) AS accepts_requests,
 ARRAY(SELECT region_id FROM palata_expert_regions WHERE expert_id=u.id) AS regions,
 coalesce(e.directions,'{}'::uuid[]) AS verified
 FROM palata_users u LEFT JOIN palata_expert_profiles p ON p.user_id=u.id
 LEFT JOIN palata_pilot_eligible e ON e.id=u.id
 WHERE u.id=$1 AND u.role='expert' AND u.is_active`,
    [uid],
  );
  need(account);
  const certificates = await many(
    `SELECT DISTINCT ec.certificate_number AS number, c.valid_to::text AS valid_to,
 coalesce(ec.status='verified' AND c.is_active AND (now() AT TIME ZONE 'Europe/Moscow')::date BETWEEN c.valid_from AND c.valid_to,false) AS active
 FROM palata_expert_certificates ec JOIN palata_users u ON u.id=ec.expert_id
 LEFT JOIN palata_certificates c ON
 upper(regexp_replace(c.certificate_number,'[№#[:space:]]','','g'))=upper(regexp_replace(ec.certificate_number,'[№#[:space:]]','','g'))
 AND lower(regexp_replace(trim(c.expert_full_name),'[[:space:]]+',' ','g'))=lower(regexp_replace(trim(u.full_name),'[[:space:]]+',' ','g'))
 WHERE ec.expert_id=$1 ORDER BY number`,
    [uid],
  );
  return { ...account, certificates };
}

export async function saveAccount({
  uid,
  b,
  one,
  many,
  validateDirections,
  regions,
}) {
  need(
    await one(
      "SELECT id FROM palata_users WHERE id=$1 AND role='expert' AND is_active FOR UPDATE",
      [uid],
    ),
  );
  const years = b.experience_years;
  need(
    years === null || (Number.isInteger(years) && years >= 0 && years <= 100),
    "Проверьте стаж в годах",
    400,
  );
  const regionIds = (await regions()).map((r) => r.id);
  need(
    Array.isArray(b.regions) &&
      b.regions.length > 0 &&
      b.regions.every((id) => regionIds.includes(id)),
    "Выберите хотя бы один регион работы",
    400,
  );
  const uniqueRegions = [...new Set(b.regions)];
  const extras = await validateDirections(b.extra_directions || []);
  const other = otherDirection(b.other_direction, true);
  need(
    Array.isArray(b.formats) &&
      b.formats.every((x) => formats.includes(x)) &&
      typeof b.remote === "boolean" &&
      typeof b.accepts_requests === "boolean" &&
      typeof b.business_trip_ready === "boolean",
    "Проверьте условия работы",
    400,
  );
  need(
    !b.accepts_requests ||
      b.formats.some((x) => ["exam", "review", "joint", "complex"].includes(x)),
    "Выберите хотя бы один вид работы или отключите приём заказов",
    400,
  );
  await many(
    `INSERT INTO palata_expert_profiles(user_id,bio,education,experience_years,business_trip_ready,accepts_requests)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id) DO UPDATE SET bio=excluded.bio,education=excluded.education,
 experience_years=excluded.experience_years,business_trip_ready=excluded.business_trip_ready,accepts_requests=excluded.accepts_requests,updated_at=now()`,
    [
      uid,
      field(b.bio, 2000, 0, true) || null,
      field(b.education, 1500, 0, true) || null,
      years,
      b.business_trip_ready,
      b.accepts_requests,
    ],
  );
  await many(
    "DELETE FROM palata_expert_regions WHERE expert_id=$1 AND NOT (region_id=ANY($2::uuid[]))",
    [uid, uniqueRegions],
  );
  await many(
    `INSERT INTO palata_expert_regions(expert_id,region_id) SELECT $1,x FROM unnest($2::uuid[]) x
 WHERE NOT EXISTS(SELECT 1 FROM palata_expert_regions er WHERE er.expert_id=$1 AND er.region_id=x)`,
    [uid, uniqueRegions],
  );
  const saved = await one(
    `INSERT INTO palata_pilot_profiles(user_id,other_direction,extra_directions,formats,remote) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT(user_id) DO UPDATE SET other_direction=excluded.other_direction,extra_directions=excluded.extra_directions,
 formats=excluded.formats,remote=excluded.remote RETURNING public_no::text AS number`,
    [uid, other, extras, [...new Set(b.formats)], b.remote],
  );
  return saved;
}
