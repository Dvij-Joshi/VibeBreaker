import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { faq, fixGuideSteps, landing } from "@/content";

const CANONICAL = "https://vibebreaker.vercel.app/fix-vibe-coded-apps";

const guideSchema = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "TechArticle",
      headline: "How to Fix & Secure a Vibe-Coded Website Before Production",
      description:
        "Step-by-step guide to fix vibe-coded websites built with Cursor, Lovable, Bolt, or Replit. Close IDOR, token leaks, role spoofing, and DOM XSS locally.",
      image: "https://vibebreaker.vercel.app/og-card.png",
      url: CANONICAL,
      author: { "@type": "Person", name: "Dvij Joshi", url: "https://github.com/Dvij-Joshi" },
      publisher: {
        "@type": "Organization",
        name: "VibeBreaker",
        url: "https://vibebreaker.vercel.app/",
        logo: {
          "@type": "ImageObject",
          url: "https://vibebreaker.vercel.app/icon-512.png",
          width: 512,
          height: 512,
        },
      },
      datePublished: "2026-12-14",
      dateModified: "2026-12-18",
      about: [
        "Vibe coding security",
        "Real-environment website load testing",
        "Slow 3G network chaos simulation",
        "IDOR and Broken Object-Level Authorization",
        "Chrome DevTools security testing",
        "DOM XSS remediation",
      ],
    },
    {
      "@type": "HowTo",
      name: "How to fix security vulnerabilities in a vibe-coded website",
      description:
        "Audit and remediate broken authentication, leaked storage tokens, client-trusted flags, and DOM XSS in AI-generated web apps using VibeBreaker.",
      totalTime: "PT10M",
      tool: [{ "@type": "HowToTool", name: "VibeBreaker Desktop + Docker" }],
      step: fixGuideSteps.map((s, i) => ({
        "@type": "HowToStep",
        position: i + 1,
        name: s.title,
        text: `${s.symptom} Fix: ${s.fix}`,
        url: `${CANONICAL}#step-${s.n}`,
      })),
    },
    {
      "@type": "FAQPage",
      mainEntity: faq.slice(0, 4).map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: { "@type": "Answer", text: item.a },
      })),
    },
  ],
};

export const Route = createFileRoute("/fix-vibe-coded-apps")({
  head: () => ({
    meta: [
      { title: "How to Test & Fix a Vibe-Coded Website (8 Checks) | VibeBreaker" },
      {
        name: "description",
        content:
          "Test and fix vibe-coded websites built with Cursor, Lovable, Bolt, or Replit against Slow 3G, traffic spikes, IDOR, token leaks, and DOM XSS locally.",
      },
      { property: "og:title", content: "How to Test & Fix a Vibe-Coded Website (8 Checks) | VibeBreaker" },
      {
        property: "og:description",
        content:
          "8 real-environment load, network, browser DevTools, and security checks for AI-generated web apps — plus how to verify every fix locally with VibeBreaker.",
      },
      { property: "og:image", content: "https://vibebreaker.vercel.app/og-card.png" },
      { name: "twitter:image", content: "https://vibebreaker.vercel.app/og-card.png" },
      { property: "og:type", content: "article" },
      { property: "og:url", content: CANONICAL },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [{ rel: "canonical", href: CANONICAL }],
    scripts: [
      {
        type: "application/ld+json",
        children: JSON.stringify(guideSchema),
      },
    ],
  }),
  component: FixVibeCodedApps,
});

function FixVibeCodedApps() {
  return (
    <main className="section-wrap" style={{ maxWidth: 920, paddingTop: 60, paddingBottom: 96 }}>
      <Link to="/" className="text-link">← Back to VibeBreaker</Link>
      <p className="eyebrow" style={{ marginTop: 48 }}>SECURITY FIELD GUIDE / VIBE-CODED APPS</p>
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,3.9rem)", marginTop: 14 }}>
        How to test and fix a vibe-coded website before production.
      </h1>
      <p className="font-mono text-xs text-muted-foreground mt-4">
        BY DVIJ JOSHI · UPDATED DECEMBER 18, 2026
      </p>
      <p className="mt-5 text-base leading-7 text-muted-foreground" style={{ maxWidth: 680 }}>
        Apps scaffolded rapidly with Cursor, Lovable, Bolt, Replit, or v0 often pass typechecks and happy-path clicks while breaking under concurrent users, Slow 3G throttling, or runtime security probes. Use this 8-point checklist (or automate it locally with VibeBreaker) before opening your app to real traffic.
      </p>

      <ol style={{ listStyle: "none", padding: 0, marginTop: 48 }}>
        {fixGuideSteps.map((step) => (
          <li
            id={`step-${step.n}`}
            key={step.n}
            className="problem-line"
            style={{ alignItems: "flex-start" }}
          >
            <span>{step.n}</span>
            <div style={{ display: "grid", gap: 10 }}>
              <h2>{step.title}</h2>
              <p><strong>What breaks:</strong> {step.symptom}</p>
              <p><strong>How to fix it:</strong> {step.fix}</p>
              <code className="font-mono text-xs border border-border bg-white/60 px-3 py-2 inline-block w-fit">
                {step.probe}
              </code>
            </div>
          </li>
        ))}
      </ol>

      <section className="mt-14 border border-border bg-white/60 p-7">
        <p className="eyebrow">AUTOMATE THE VERIFICATION</p>
        <h2 style={{ fontSize: "clamp(1.4rem,2.6vw,2rem)", marginTop: 10 }}>
          Verify fixes against your running localhost server.
        </h2>
        <p className="mt-3 text-sm leading-6 text-muted-foreground" style={{ maxWidth: 640 }}>
          Run VibeBreaker on Windows alongside your local dev server and Docker Desktop. Six agents crawl live routes, review test cases at a human approval gate, run HTTP API and isolated Chromium DevTools probes, and export concrete traces ready to feed back into your editor.
        </p>
        <div className="actions" style={{ marginTop: 22 }}>
          <Link to="/download" className="button-primary">
            Download VibeBreaker <ArrowUpRight size={18} />
          </Link>
          <a href={landing.github} className="text-link">
            Inspect source on GitHub <ArrowUpRight size={17} />
          </a>
        </div>
      </section>
    </main>
  );
}
