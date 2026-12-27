import { beforeRegistrationStart, registrationStartNotice } from "@/lib/festival-registration";
import { SchoolRegistration } from "@/components/school-registration";
import { SiteShell } from "@/components/site-shell";

export const dynamic = "force-dynamic";

export default function RegistrationPage() { return <SiteShell>{beforeRegistrationStart() ? <p className="mx-auto my-12 max-w-3xl px-6 text-lg font-bold">{registrationStartNotice}</p> : <SchoolRegistration configured={Boolean(process.env.DATABASE_URL)} />}</SiteShell>; }
