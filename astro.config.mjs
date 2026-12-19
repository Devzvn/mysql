// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

const site = process.env.SITE_URL || 'https://devzvn.github.io';
const base = process.env.BASE_PATH || '/';

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 在 Shiki 接手之前，把 ```mermaid 代码块换成交给 mermaid.js 渲染的容器。
function remarkMermaid() {
  return (tree) => {
    const visit = (node, parent, index) => {
      if (node.type === 'code' && node.lang === 'mermaid' && parent && typeof index === 'number') {
        parent.children[index] = {
          type: 'html',
          value: `<div class="mermaid">${escapeHtml(node.value)}</div>`,
        };
        return;
      }
      if (Array.isArray(node.children)) {
        node.children.forEach((child, i) => visit(child, node, i));
      }
    };
    visit(tree, null, -1);
  };
}

export default defineConfig({
  site,
  base,
  vite: {
    plugins: [tailwindcss()],
  },
  markdown: {
    remarkPlugins: [remarkMath, remarkMermaid],
    rehypePlugins: [[rehypeKatex, { throwOnError: true }]],
    shikiConfig: {
      theme: 'github-dark-default',
      wrap: true,
    },
  },
});
