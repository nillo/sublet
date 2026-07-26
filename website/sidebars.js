// @ts-check
/** @type {import('@docusaurus/plugin-content-docs').SidebarsConfig} */
const sidebars = {
  docs: [
    'intro',
    'quickstart',
    {
      type: 'category',
      label: 'Using it',
      collapsed: false,
      items: ['models', 'providers', 'integrations', 'api', 'configuration'],
    },
    'findings',
    'license',
  ],
};
module.exports = sidebars;
