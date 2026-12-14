import { createFileRoute, Link } from "@tanstack/react-router";
import { termsTitle, termsUpdated } from "@/content";
import { TermsBody } from "@/components/TermsBody";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms and Conditions — VibeBreaker" },
      { name: "description", content: "Authorized use terms and safety responsibilities for downloading and running VibeBreaker Desktop." },
      { property: "og:url", content: "https://vibebreaker.vercel.app/terms" },
    ],
    links: [{ rel: "canonical", href: "https://vibebreaker.vercel.app/terms" }],
  }),
  component: Terms,
});

function Terms() {
  return <main className="section-wrap" style={{ maxWidth: 860, paddingTop: 60, paddingBottom: 90 }}>
    <Link to="/" className="text-link">← Back home</Link>
    <h1 style={{ fontSize: "clamp(1.8rem,3.2vw,2.5rem)", marginTop: 40 }}>{termsTitle}</h1>
    <p className="eyebrow" style={{ marginTop: 16 }}>{termsUpdated}</p>
    <TermsBody />
    <Link to="/download" className="button-primary" style={{ marginTop: 40 }}>Go to download →</Link>
  </main>;
}
