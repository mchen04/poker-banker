import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import postcss from 'postcss';
import ts from 'typescript';

const dimension = /(?<![\w-])-?(?:\d*\.)?\d+(?:px|r?(?:em|ex|cap|ch|ic|lh)|[sld]?v(?:[hwib]|min|max)|pt|pc|cm|mm|in|q|cq\w+|ms|s)\b/i;
const color = /#(?:[a-f\d]{3,8})\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color|light-dark)\(/i;
const paint = /(?:color|fill|stroke|background(?:-image)?|shadow|outline|border(?:-(?:top|right|bottom|left|block|inline))?)$/i;
const numberRole = /^(?:font-weight|line-height|stroke-width|opacity|z-index|--.*)$/;

function raw(prop: string, value: string) {
  if (dimension.test(value) || color.test(value) || value.includes('env(safe-area-')) return true;
  if (numberRole.test(prop) && /^-?[\d.]+$/.test(value) && Number(value) !== 0) return true;
  if (/^(?:font|font-family)$/.test(prop)) return !/^(?:inherit|var\()/.test(value);
  if (/gap$|^(?:margin|padding|inset)/.test(prop) && /\d%/.test(value)) return true;
  if (!paint.test(prop)) return false;
  // Named colours can also occur in a border shorthand or a var() fallback.
  const keywords = value.replace(/--[\w-]+|url\([^)]*\)/gi, '').match(/[a-z][a-z-]*/gi) ?? [];
  return keywords.some(word => !/^(?:var|none|transparent|currentColor|inherit|initial|unset|solid|dashed|dotted|inset|color-mix|in|srgb|calc|(?:linear|radial|conic)-gradient|(?:padding|border|content)-box|to|top|bottom|left|right)$/i.test(word));
}

function cssInventory(file: string, css: string) {
  const root = postcss.parse(css, { from: file });
  const entries: string[] = [];
  const first = root.nodes.find(node => node.type !== 'comment');
  if (file === 'style.css' && !(first?.type === 'atrule' && first.name === 'import' && /^['"]\.\/tokens\.css['"]$/.test(first.params))) {
    throw new Error('Import tokens.css first');
  }
  root.walk(rule => {
    if (rule.type !== 'rule' && rule.type !== 'atrule') return;
    if (file === 'tokens.css') {
      if (rule.type === 'rule' && rule.selector !== ':root') throw rule.error('Keep components out of tokens.css');
      return;
    }
    const declarations: string[] = [];
    for (const node of rule.nodes ?? []) {
      if (node.type !== 'decl') continue;
      const { prop, value } = node;
      // Chip families describe the photographed chips, not interface roles.
      if (prop === '--chip-color' && rule.type === 'rule' && /^\.stack-index\.color-\w+$/.test(rule.selector)) continue;
      const checked = value.replace(/url\((['"]?)data:image\/svg\+xml,([\s\S]*?)\1\)/gi, (_, _quote, svg) => {
        const styles = inlineInventory('icon.svg', decodeURIComponent(svg));
        declarations.push(...styles);
        return '';
      });
      if (raw(prop, checked)) declarations.push(`${prop}: ${checked}`);
    }
    if (declarations.length) {
      const scope = [rule.type === 'rule' ? rule.selector : `@${rule.name} ${rule.params}`];
      for (let parent = rule.parent; parent && parent.type !== 'root'; parent = parent.parent) {
        if (parent.type === 'atrule') scope.unshift(`@${parent.name} ${parent.params}`);
        if (parent.type === 'rule') scope.unshift(parent.selector);
      }
      entries.push(`${file} ${scope.join(' ')} { ${declarations.join('; ')} }`);
    }
  });
  return entries;
}

const iconProp = /^(?:color|fill|stroke|stroke-?width|(?:fill-?|stroke-?)?opacity|font-?size|font-?weight)$/i;

function inlineInventory(file: string, code: string) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('.svg') ? ts.ScriptKind.TSX : undefined);
  const entries: string[] = [];
  const record = (key: string, value: string) => entries.push(`${file} ${key}: ${value}`);
  function inspect(key: string, node: ts.Node) {
    if (ts.isConditionalExpression(node)) {
      inspect(key, node.whenTrue);
      inspect(key, node.whenFalse);
    } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      inspect(key, node.expression);
    } else if (key === 'style') {
      if (ts.isObjectLiteralExpression(node)) {
        for (const property of node.properties) {
          if (ts.isPropertyAssignment(property)) inspect(property.name.getText(source).replace(/['"]/g, ''), property.initializer);
          else record(key, property.getText(source));
        }
      } else if (!['undefined', 'null'].includes(node.getText(source))) record(key, node.getText(source));
    } else if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isPrefixUnaryExpression(node)) {
      const value = ts.isStringLiteralLike(node) ? node.text : node.getText(source);
      if (Number(value) || raw(key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`), value)) record(key, value);
    } else if (ts.isTemplateExpression(node)) {
      // A measured `${height}px` has no literal length, unlike `calc(${height}px + 8px)`.
      const parts = [node.head.text, ...node.templateSpans.map(span => span.literal.text)];
      if (parts.some(part => dimension.test(part) || color.test(part))) record(key, node.getText(source));
    }
  }
  function visit(node: ts.Node) {
    if (ts.isJsxAttribute(node) && node.initializer) {
      const key = node.name.getText(source);
      const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
      const svgSize = node.parent.parent.tagName.getText(source) === 'svg' && /^(width|height)$/.test(key);
      if (value && (key === 'style' || iconProp.test(key) || svgSize)) inspect(key, value);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && node.left.expression.getText(source).endsWith('.style')) {
      inspect(node.left.name.text, node.right);
    } else if (ts.isCallExpression(node) && node.expression.getText(source).endsWith('.style.setProperty')) {
      const [key, value] = node.arguments;
      if (key && value) inspect(ts.isStringLiteralLike(key) ? key.text : key.getText(source), value);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return entries;
}

export function styleInventory() {
  const root = 'src/client';
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(file => /\.(?:css|svg|[jt]sx?)$/.test(file))
    .flatMap(file => {
      const text = readFileSync(join(root, file), 'utf8');
      return file.endsWith('.css') ? cssInventory(file, text) : inlineInventory(file, text);
    }).sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(styleInventory().join('\n'));
