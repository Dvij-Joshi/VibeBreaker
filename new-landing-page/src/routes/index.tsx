import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ArrowRight, Plus, Minus, Check, ShieldCheck } from "lucide-react";
import { agents, deep, faq, landing, problems, providers, safety, stages } from "@/content";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "VibeBreaker — Test & Fix Vibe-Coded Websites in Real Environments" },
      { name: "description", content: "Test vibe-coded websites before launch. Simulate real traffic spikes, Slow 3G networks, Chrome DevTools tampering, and security flaws locally." },
      { property: "og:title", content: "VibeBreaker — Test & Fix Vibe-Coded Websites in Real Environments" },
      { property: "og:description", content: "Six local agents plus Locust & Toxiproxy simulation to test vibe-coded websites against real traffic spikes, Slow 3G networks, broken auth, IDOR, and DOM XSS." },
      { property: "og:image", content: "https://vibebreaker.vercel.app/og-card.png" },
      { name: "twitter:image", content: "https://vibebreaker.vercel.app/og-card.png" },
      { property: "og:type", content: "website" },
      { property: "og:url", content: "https://vibebreaker.vercel.app/" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [{ rel: "canonical", href: "https://vibebreaker.vercel.app/" }],
    scripts: [
      {
        type: "application/ld+json",
        children: JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "SoftwareApplication",
              name: "VibeBreaker",
              applicationCategory: "DeveloperApplication, SecurityApplication",
              operatingSystem: "Windows",
              url: "https://vibebreaker.vercel.app/",
              image: "https://vibebreaker.vercel.app/og-card.png",
              logo: "https://vibebreaker.vercel.app/icon-512.png",
              downloadUrl: "https://vibebreaker.vercel.app/download",
              codeRepository: "https://github.com/Dvij-Joshi/VibeBreaker",
              softwareVersion: "0.3.0",
              author: { "@type": "Person", name: "Dvij Joshi" },
              description: "Local-first desktop workbench to test vibe-coded websites in real environments across HTTP APIs, Chrome DevTools, Locust load simulation, Toxiproxy Slow-3G networks, and Lighthouse.",
              featureList: [
                "Live API, business-logic, and sibling-endpoint auth boundary probing",
                "Isolated Docker Chromium DevTools cookie, localStorage, and DOM XSS inspection",
                "Real-environment AI population load testing (Locust) across Toxiproxy Fiber, 4G, Slow 3G, and packet-loss tiers",
                "Automated Lighthouse Performance, Accessibility, SEO, and CSP header verification",
                "Human-in-the-loop Approval Gate and security_audit.breaker blueprint verification",
                "Bring Your Own Model (Groq, Anthropic, OpenAI-compatible, Ollama, vLLM)",
              ],
              offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
            },
            {
              "@type": "FAQPage",
              mainEntity: faq.map((item) => ({
                "@type": "Question",
                name: item.q,
                acceptedAnswer: { "@type": "Answer", text: item.a },
              })),
            },
          ],
        }),
      },
    ],
  }),
  component: Index,
});

function AgentSymbol({ index }: { index: number }) {
  return <svg viewBox="0 0 100 100" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
    {index === 0 && <><circle cx="46" cy="44" r="24"/><circle cx="46" cy="44" r="13"/><path d="m64 63 18 18M46 13v11M15 44h11M46 64v11M66 44h11"/><circle cx="46" cy="44" r="3" fill="currentColor"/></>}
    {index === 1 && <><path d="m50 12 34 20v38L50 90 16 70V32Z"/><path d="m16 32 34 20 34-20M50 52v38M50 12v23M29 23l34 20M29 62l21 12 21-12"/></>}
    {index === 2 && <><path d="M50 12 80 24v25c0 18-14 30-30 39-16-9-30-21-30-39V24Z"/><path d="m34 49 11 11 23-25"/><path d="M27 28 50 19l23 9"/></>}
    {index === 3 && <><path d="m53 10-29 45h24l-3 35 31-49H52Z"/><path d="M15 27h16M9 42h12M69 69h17M74 54h17"/></>}
    {index === 4 && <><circle cx="50" cy="50" r="33"/><path d="M17 50h66M50 17v66M27 27l46 46M27 73l46-46"/><circle cx="50" cy="50" r="16" fill="var(--paper)"/><circle cx="50" cy="50" r="6" fill="currentColor"/></>}
    {index === 5 && <><path d="M27 14h33l16 17v55H27Z"/><path d="M60 14v18h16M38 47h27M38 58h20M38 69h27"/><path d="m14 32 7 7-7 7"/></>}
  </svg>;
}

function Index() {
  const root = useRef<HTMLDivElement>(null);
  const skip = useRef<() => void>(() => document.documentElement.classList.remove("intro"));
  const [chosen, setChosen] = useState(0);
  const [active, setActive] = useState(0);
  const [ready, setReady] = useState(false);
  const current = agents[chosen] ?? agents[0]!;
  const focused = agents[active] ?? agents[0]!;
  useEffect(() => {
    setReady(true);
    let disposed = false;
    let ctx: { revert: () => void } | undefined;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) { document.documentElement.classList.remove("intro"); return; }
    void Promise.all([import("gsap"), import("gsap/ScrollTrigger")]).then(([{ gsap }, { ScrollTrigger }]) => {
      if (disposed) return;
      gsap.registerPlugin(ScrollTrigger);
      ctx = gsap.context(() => {
        const finish = () => {
          document.documentElement.classList.remove("intro");
          gsap.set("[data-agent], .agent-symbol, .agent-error, .page-arrive, .intro-caption", { clearProps: "transform,opacity" });
          ScrollTrigger.refresh();
        };
        if (document.documentElement.classList.contains("intro")) {
          const tl = gsap.timeline({ onComplete: finish });
          skip.current = () => { tl.progress(1); finish(); };
          tl.fromTo(".intro-caption", { opacity: 0, y: 15 }, { opacity: 1, y: 0, duration: .5 })
            .fromTo("[data-agent]", { y: -70, opacity: 0 }, { y: -35, opacity: 1, duration: .65, stagger: .07, ease: "power3.out" }, .15)
            .to(".intro-status-error", { opacity: 0, duration: .3 }, 1.25)
            .to(".intro-status-fixed", { opacity: 1, duration: .3 }, 1.5)
            .to(".agent-error", { opacity: 0, duration: .3, stagger: .1 }, 1.55)
            .to(".agent-symbol", { opacity: 1, scale: 1, duration: .6, stagger: .1, ease: "power3.out" }, 1.6)
            .to("[data-agent]", { y: 0, duration: 1, stagger: .06, ease: "power4.inOut" }, 2.25)
            .to(".intro-caption", { opacity: 0, y: -15, duration: .4 }, 2.5)
            .to(".page-arrive", { opacity: 1, y: 0, duration: .8, stagger: .06 }, 2.9);
        }
        gsap.utils.toArray<HTMLElement>("[data-reveal]").forEach(el => {
          gsap.fromTo(el, { y: 35, opacity: .15 }, { y: 0, opacity: 1, duration: .85, ease: "power3.out", scrollTrigger: { trigger: el, start: "top 92%" } });
        });
        gsap.utils.toArray<HTMLElement>("[data-stage]").forEach((el, i) => {
          ScrollTrigger.create({ trigger: el, start: "top 55%", end: "bottom 55%", onEnter: () => setActive(i), onEnterBack: () => setActive(i) });
        });
      }, root);
    }).catch(() => document.documentElement.classList.remove("intro"));
    return () => { disposed = true; ctx?.revert(); document.documentElement.classList.remove("intro"); };
  }, []);

  return <div ref={root} data-ready={ready ? "true" : "false"}>
    <header className="site-header page-arrive">
      <a href="#top" className="wordmark"><span className="brand-mark">[v/b]</span> VibeBreaker<span className="brand-period">.</span></a>
      <nav aria-label="Main navigation"><a href="#architecture">The system</a><a href="#capabilities">Capabilities</a><a href="#safety">Safety</a></nav>
      <Link to="/download" className="nav-download">Get the workbench <ArrowUpRight size={17}/></Link>
    </header>
    <main>
      <section id="top" className="hero section-wrap">
        <div className="hero-copy page-arrive"><div className="eyebrow"><span className="tiny-square"/>{landing.eyebrow}<span className="edition">FIELD NOTES — 001</span></div>
          <h1>{landing.headline}<br/><span className="headline-secondary">{landing.headlineEnd}</span></h1>
          <div className="hero-bottom"><p>{landing.description}</p><div className="actions"><Link className="button-primary" to="/download">Download for desktop <ArrowUpRight size={19}/></Link><a href="#architecture" className="text-link">Meet the agents <ArrowRight size={18}/></a></div></div>
        </div>
        <div className="intro-caption" aria-hidden="true"><p className="eyebrow">SIMULATED APPLICATION / BEFORE PRODUCTION</p><h2>{landing.introTitle}</h2><div className="intro-status"><span className="intro-status-error">6 open issues. No clear picture.</span><span className="intro-status-fixed">{landing.introFixed}</span></div></div>
        <div className="agent-workflow" aria-label="Six-agent workflow">
          <div className="workflow-meta page-arrive"><span>THE VIBE SYSTEM</span><span>DISCOVERY → EVIDENCE</span></div>
          <svg className="circuit-lines page-arrive" viewBox="0 0 1200 230" preserveAspectRatio="none" aria-hidden="true"><path d="M100 85H220V150H300H420V85H500H620V150H700H820V85H900H1020V150H1100"/><path className="circuit-pulse" d="M100 85H220V150H300H420V85H500H620V150H700H820V85H900H1020V150H1100"/></svg>
          <div className="agent-row">{agents.map((a, i) => <button key={a.n} data-agent className={`agent-node ${chosen === i ? "selected" : ""}`} onClick={() => setChosen(i)} aria-pressed={chosen === i} aria-label={`Meet ${a.t}`}>
            <span className="agent-round"><span className="agent-symbol"><AgentSymbol index={i}/></span><span className="agent-error"><span>ISSUE / {a.n}</span><strong>{a.err.split(" · ").at(-1)}</strong><span>UNRESOLVED <Plus size={12}/></span></span></span>
            <span className="agent-label page-arrive"><span className="agent-number">{a.n} / {stages[i]}</span><strong>{a.t}</strong></span>
          </button>)}</div>
          <div className="workflow-detail page-arrive" aria-live="polite"><div><span className="detail-marker">↳</span><strong>{current.t}</strong><span>{current.d}.</span></div><span className="demo-label">ILLUSTRATIVE WORKFLOW</span></div>
        </div>
        <div className="hero-footer page-arrive"><span>YOUR MACHINE. YOUR MODELS. YOUR CONTROL.</span><a href="#overview">Scroll to investigate <span>↓</span></a></div>
        <button className="skip-intro" onClick={() => skip.current()}>Skip opening <ArrowRight size={16}/></button>
      </section>
      <section id="overview" className="overview section-wrap"><div className="section-kicker"><span>01 / THE BLIND SPOTS</span><span>STATIC ISN’T THE WHOLE STORY</span></div><div className="overview-body"><h2 data-reveal>Code looks fine.<br/>Reality disagrees.</h2><div>{problems.map((p,i) => <div className="problem-line" key={p.t} data-reveal><span>0{i+1}</span><div><h3>{p.t}</h3><p>{p.d}</p></div><ArrowUpRight size={22}/></div>)}</div></div></section>
      <section id="architecture" className="architecture"><div className="band-inner"><div className="section-kicker"><span>02 / THE MULTI-AGENT SYSTEM</span><span>EVERY HAND-OFF, VISIBLE</span></div><div className="architecture-layout"><div className="system-sticky"><h2>{landing.architectureTitle}</h2><div className="large-agent"><span className="orbit-label">VIBE / {focused.n}</span><AgentSymbol index={active}/><span className="orbit-label orbit-bottom">{stages[active]} → {stages[active+1] ?? "Evidence"}</span></div><div className="system-index" aria-label="Workflow stages">{agents.map((a,i)=><button key={a.n} onClick={()=>{setActive(i); document.getElementById(`stage-${i}`)?.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'center'});}} className={active===i?'active':''} aria-label={`Go to ${a.t}`} aria-pressed={active===i}>{a.n}</button>)}</div><p className="system-note">Not a black box. A chain of accountable decisions.</p></div><div className="stage-list">{agents.map((a,i)=><article id={`stage-${i}`} key={a.n} data-stage className={`stage ${active===i?'active':''}`}><div className="stage-top"><span>{a.n} / {stages[i]}</span>{i===2?<span className="approval-label">YOU’RE IN THE LOOP</span>:<ArrowUpRight size={20}/>}</div><h3>{a.t}</h3><p>{a.d}.</p><ul>{a.items.map(x=><li key={x}>{x}</li>)}</ul><div className="handoff"><span>OUTPUT</span><span>{i===0?'Application surface map':i===1?'Structured test plan':i===2?'Your approved plan':i===3?'Observed behavior & evidence':i===4?'Correlated findings':'Actionable report'}</span><ArrowRight size={17}/></div></article>)}</div></div></div></section>
      <section id="capabilities" className="capabilities section-wrap"><div className="section-kicker"><span>03 / UNDER THE SURFACE</span><span>BUILT TO SHOW ITS WORK</span></div><h2 data-reveal>{landing.capabilitiesTitle}</h2><div className="capability-feature" data-reveal><div className="browser-drawing" aria-label="Illustrative browser inspection"><div className="browser-bar"><span>○ ○ ○</span><span>localhost / your-app</span><Plus size={14}/></div><div className="browser-inner"><span className="inspection-tag">ISOLATED CHROMIUM</span><div className="wireframe-nav"/><div className="wireframe-head"/><div className="wireframe-line"/><div className="wireframe-columns"><div/><div/><div/></div><div className="inspection-cross">+</div><div className="inspection-note">SESSION BOUNDARY<br/><Check size={14}/> Evidence captured</div></div><div className="browser-foot">DOM · STORAGE · NETWORK <span>↗ DEVTOOLS</span></div></div><div className="capability-copy"><span className="eyebrow">01 / {deep[0]?.tag}</span><h3>{deep[0]?.t}</h3><p>Follow the session, inspect the boundaries, and see the evidence—not just a red flag.</p><ul>{deep[0]?.items.map(x=><li key={x}><Check size={16}/>{x}</li>)}</ul></div></div><div className="capability-ledger">{deep.slice(1).map((f,i)=><details key={f.tag} data-reveal><summary><span className="ledger-number">0{i+2}</span><span><small>{f.tag}</small><strong>{f.t}</strong></span><Plus className="expand-plus" size={24}/><Minus className="expand-minus" size={24}/></summary><div className="ledger-body"><ul>{f.items.map(x=><li key={x}>{x}</li>)}</ul><code>{f.code}</code><span className="demo-label">ILLUSTRATIVE EXAMPLE</span></div></details>)}</div></section>
      <section id="safety" className="safety"><div className="band-inner"><div className="section-kicker"><span>04 / EXPLICIT BOUNDARIES</span><ShieldCheck size={21}/></div><div className="safety-layout"><div><h2 data-reveal>{landing.safetyTitle}</h2><p>Only for applications you own<br/>or are authorized to test.</p></div><ul>{safety.map((s,i)=><li key={s} data-reveal><span>0{i+1}</span>{s}<Check size={20}/></li>)}</ul></div></div></section>
      <section className="models section-wrap"><span className="eyebrow">LOCAL-FIRST. NEVER LOCKED IN.</span><h2 data-reveal>Bring your own intelligence.</h2><p>A different model for every agent. No required SaaS backend.</p><ul>{providers.map(p=><li key={p}>{p}<span>↗</span></li>)}</ul></section>
      <section id="faq" className="faq section-wrap"><div><span className="eyebrow">A FEW GOOD QUESTIONS</span><h2>Before you<br/>break anything.</h2><Link to="/fix-vibe-coded-apps" className="text-link mt-6">How to fix a vibe-coded website <ArrowRight size={17}/></Link></div><div>{faq.map(f=><details key={f.q}><summary>{f.q}<Plus size={18}/></summary><p>{f.a}</p></details>)}</div></section>
      <section id="download" className="download"><div className="band-inner"><span className="eyebrow">THE NEXT STEP IS YOURS</span><h2 data-reveal>{landing.downloadTitle}</h2><div className="actions"><Link to="/download" className="button-primary">Get VibeBreaker <ArrowUpRight size={20}/></Link><a href={landing.github} className="text-link">View on GitHub <ArrowUpRight size={18}/></a></div><p>Desktop workbench · Local-first · Bring your own models</p></div></section>
    </main>
  </div>;
}
