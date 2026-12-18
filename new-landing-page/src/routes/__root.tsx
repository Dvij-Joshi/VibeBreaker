import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { type ReactNode } from "react";
import { Analytics } from "@vercel/analytics/react";

import appCss from "../styles.css?url";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          This page didn't load
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Try again
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    // Replace these placeholders with the app's name and description when first building the app.
    // Each content route, / included, must still set its own head(). Never add og:image or
    // twitter:image here: every page without its own would inherit the root's preview image.
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "VibeBreaker — Test & Fix Vibe-Coded Websites in Real Environments" },
      { name: "description", content: "Test vibe-coded websites before launch. Simulate real traffic spikes, Slow 3G networks, Chrome DevTools tampering, and security flaws locally." },
      { name: "keywords", content: "test vibe coded website, tools to test vibecoded websites, fix vibe coded website, real environment load testing, Slow 3G testing, vibe coding security, Cursor security audit, Lovable security fix, Bolt security testing, Replit app vulnerabilities, IDOR, DOM XSS, VibeBreaker" },
      { name: "robots", content: "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" },
      { name: "theme-color", content: "#FFD369" },
      { name: "author", content: "Dvij Joshi" },
      { property: "og:site_name", content: "VibeBreaker" },
      { property: "og:locale", content: "en_US" },
      { property: "og:title", content: "VibeBreaker — Test & Fix Vibe-Coded Websites in Real Environments" },
      { property: "og:description", content: "Local-first workbench to test vibe-coded web apps under real traffic, Slow 3G networks, Chrome DevTools inspection, and chaos faults." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    scripts: [
      {
        type: "application/ld+json",
        children: JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "WebSite",
              "@id": "https://vibebreaker.vercel.app/#website",
              name: "VibeBreaker",
              alternateName: ["VibeBreaker by Dvij", "vibe-breaker"],
              url: "https://vibebreaker.vercel.app/",
              publisher: { "@id": "https://vibebreaker.vercel.app/#organization" },
              description: "Local-first workbench to test vibe-coded websites in real environments: API security, Chrome DevTools tampering, Locust load testing, and Toxiproxy network chaos.",
            },
            {
              "@type": "Organization",
              "@id": "https://vibebreaker.vercel.app/#organization",
              name: "VibeBreaker",
              url: "https://vibebreaker.vercel.app/",
              logo: {
                "@type": "ImageObject",
                url: "https://vibebreaker.vercel.app/icon-512.png",
                width: 512,
                height: 512,
              },
              sameAs: ["https://github.com/Dvij-Joshi/VibeBreaker"],
            },
          ],
        }),
      },
      {
        children:
          "if(location.pathname==='/'&&!matchMedia('(prefers-reduced-motion: reduce)').matches){document.documentElement.classList.add('intro');setTimeout(function(){document.documentElement.classList.remove('intro')},7000)}",
      },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,800&family=DM+Sans:wght@400;500;700&family=JetBrains+Mono:wght@400;600&display=swap",
      },
      { rel: "icon", href: "/favicon.ico", sizes: "any" },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
      { rel: "icon", href: "/icon-48.png", type: "image/png", sizes: "48x48" },
      { rel: "icon", href: "/icon-96.png", type: "image/png", sizes: "96x96" },
      { rel: "icon", href: "/icon-192.png", type: "image/png", sizes: "192x192" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180" },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();

  return (
    <QueryClientProvider client={queryClient}>
      {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
      <Outlet />
      <footer className="site-footer section-wrap"><Link to="/" className="wordmark">VibeBreaker.</Link><span>Built for understanding. Not just operating.</span><nav style={{display:"flex",gap:20,fontSize:11,flexWrap:"wrap"}}><Link to="/fix-vibe-coded-apps">Fix guide</Link><Link to="/download">Download</Link><Link to="/terms">Terms</Link><Link to="/colophon">Behind the design</Link></nav></footer>
      <Analytics />
    </QueryClientProvider>
  );
}
