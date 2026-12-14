import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { landing, termsTitle, termsUpdated } from "@/content";
import { TermsBody } from "@/components/TermsBody";

export const Route = createFileRoute("/download")({
  head: () => ({
    meta: [
      { title: "Download VibeBreaker Desktop (Windows) | VibeBreaker" },
      { name: "description", content: "Accept authorized testing terms and download the VibeBreaker desktop workbench for Windows to test and fix vibe-coded websites on localhost." },
      { property: "og:title", content: "Download VibeBreaker Desktop (Windows) | VibeBreaker" },
      { property: "og:image", content: "https://vibebreaker.vercel.app/og-card.png" },
      { name: "twitter:image", content: "https://vibebreaker.vercel.app/og-card.png" },
      { property: "og:url", content: "https://vibebreaker.vercel.app/download" },
    ],
    links: [{ rel: "canonical", href: "https://vibebreaker.vercel.app/download" }],
  }),
  component: Download,
});

function Download() {
  const [agreed, setAgreed] = useState(false);
  return <main className="section-wrap" style={{ maxWidth: 860, paddingTop: 60, paddingBottom: 90 }}>
    <Link to="/" className="text-link">← Back home</Link>
    <p className="eyebrow" style={{ marginTop: 40 }}>DOWNLOAD / DESKTOP WORKBENCH</p>
    <h1 style={{ fontSize: "clamp(1.8rem,3.2vw,2.5rem)" }}>Read, accept, download.</h1>
    <section aria-label="Terms and Conditions" className="border border-ink bg-white/60 p-6 mt-8" style={{ maxHeight: 420, overflowY: "auto" }}>
      <h2 className="text-lg font-bold">{termsTitle}</h2>
      <p className="eyebrow" style={{ marginTop: 8 }}>{termsUpdated}</p>
      <TermsBody />
    </section>
    <label className="flex items-start gap-3 mt-6 cursor-pointer">
      <input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} className="mt-1 size-5 accent-[#222831]" />
      <span>I have read and accept the <Link to="/terms" className="underline">Terms and Conditions</Link>, and I will only test systems I own or am authorized to test.</span>
    </label>
    <div className="mt-8">
      {agreed
        ? <a href={landing.downloadUrl} download className="button-primary">Download <ArrowUpRight size={19} /></a>
        : <button type="button" disabled className="button-primary opacity-40 cursor-not-allowed">Download <ArrowUpRight size={19} /></button>}
    </div>
  </main>;
}
