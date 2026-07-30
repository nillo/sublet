import React from 'react';
import Link from '@docusaurus/Link';
import Layout from '@theme/Layout';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

export default function Home() {
  const { siteConfig } = useDocusaurusContext();
  return (
    <Layout title="sublet" description={siteConfig.tagline}>
      <header className="hero hero--primary" style={{ padding: '4rem 0' }}>
        <div className="container">
          <h1 className="hero__title">sublet</h1>
          <p className="hero__subtitle">{siteConfig.tagline}</p>
          <p style={{ maxWidth: 640, margin: '0 auto 2rem', opacity: 0.85 }}>
            One local endpoint speaking OpenAI, OpenRouter and Anthropic — backed by
            Claude Max, ChatGPT/Codex, z.ai and Grok. Bun + TypeScript, zero runtime
            dependencies.
          </p>
          <div style={{ display: 'flex', gap: '1rem', justifyContent: 'center', flexWrap: 'wrap' }}>
            <Link className="button button--secondary button--lg" to="/docs/quickstart">
              Quick start
            </Link>
            <Link className="button button--outline button--secondary button--lg" to="/docs/intro">
              What it does
            </Link>
            <Link className="button button--outline button--secondary button--lg" to="/docs/changelog">
              v0.3 release
            </Link>
          </div>
        </div>
      </header>
      <main className="container" style={{ padding: '3rem 1rem' }}>
        <pre style={{ overflowX: 'auto' }}>{`your app ──OpenAI ─────┐                    ┌──▶ Claude Max      api.anthropic.com
         ──OpenRouter ─┼──▶ sublet :8788 ───┼──▶ z.ai GLM        api.z.ai
         ──Anthropic ──┘                    ├──▶ Grok Build      cli-chat-proxy.grok.com
                                            ├──▶ Codex/ChatGPT   chatgpt.com
                                            └──▶ OpenRouter      (metered, optional)`}</pre>
        <section style={{ marginTop: '2.5rem' }}>
          <h2>v0.3 verified across 18 routes</h2>
          <p>
            The 31 July 2026 live matrix passed 58 capability checks across
            subscription and OpenRouter routes. Fifteen routes were fully green;
            three direct Claude Max routes were externally quota-blocked while
            the same models passed through OpenRouter.
          </p>
          <Link to="/docs/changelog">Read the release evidence →</Link>
        </section>
      </main>
    </Layout>
  );
}
