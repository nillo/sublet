// @ts-check
const { themes } = require("prism-react-renderer");

const ORG = "proofofwork-agency";
const REPO = "sublet";

/** @type {import('@docusaurus/types').Config} */
const config = {
  title: "sublet",
  tagline: "Sublet your AI coding-plan subscriptions to your own apps",
  favicon: "img/favicon.svg",

  url: `https://${ORG}.github.io`,
  baseUrl: `/${REPO}/`,
  organizationName: ORG,
  projectName: REPO,
  trailingSlash: false,

  // A broken link on a docs site is a bug, not a warning — fail the build.
  onBrokenLinks: "throw",
  markdown: { hooks: { onBrokenMarkdownLinks: "warn" } },

  i18n: { defaultLocale: "en", locales: ["en"] },

  presets: [
    [
      "classic",
      /** @type {import('@docusaurus/preset-classic').Options} */
      ({
        docs: {
          sidebarPath: require.resolve("./sidebars.js"),
          editUrl: `https://github.com/${ORG}/${REPO}/tree/main/website/`,
          routeBasePath: "docs",
        },
        blog: false,
        theme: { customCss: require.resolve("./src/css/custom.css") },
      }),
    ],
  ],

  themeConfig:
    /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    ({
      image: "img/social-card.png",
      colorMode: { defaultMode: "dark", respectPrefersColorScheme: true },
      navbar: {
        title: "sublet",
        items: [
          { type: "docSidebar", sidebarId: "docs", position: "left", label: "Docs" },
          { to: "/docs/quickstart", label: "Quick start", position: "left" },
          { to: "/docs/findings", label: "Findings", position: "left" },
          { to: "/docs/changelog", label: "v0.3", position: "left" },
          {
            href: `https://github.com/${ORG}/${REPO}`,
            label: "GitHub",
            position: "right",
          },
        ],
      },
      footer: {
        style: "dark",
        links: [
          {
            title: "Docs",
            items: [
              { label: "Quick start", to: "/docs/quickstart" },
              { label: "Models", to: "/docs/models" },
              { label: "API", to: "/docs/api" },
            ],
          },
          {
            title: "More",
            items: [
              { label: "Findings", to: "/docs/findings" },
              { label: "Changelog", to: "/docs/changelog" },
              { label: "License & disclaimer", to: "/docs/license" },
              { label: "GitHub", href: `https://github.com/${ORG}/${REPO}` },
              { label: "ProofOfWork Agency", href: `https://github.com/${ORG}` },
            ],
          },
        ],
        copyright:
          `Apache-2.0 © ${new Date().getFullYear()} ProofOfWork Agency. ` +
          `Not affiliated with Anthropic, OpenAI, Z.ai, xAI or OpenRouter.`,
      },
      prism: {
        theme: themes.github,
        darkTheme: themes.dracula,
        additionalLanguages: ["bash", "json", "typescript"],
      },
    }),
};

module.exports = config;
