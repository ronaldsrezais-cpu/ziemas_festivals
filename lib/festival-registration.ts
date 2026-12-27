export const registrationStartsAt = Date.parse("2027-01-05T10:00:00+02:00");
export const registrationStartNotice = "Reģistrācija sāksies 2027. gada 5. janvārī plkst. 10.00 (pēc Latvijas laika).";

export function beforeRegistrationStart(now = Date.now()) {
  return now < registrationStartsAt;
}

export function festivalRegistrationOpen(value?: string) {
  return !beforeRegistrationStart() && value !== "false";
}
