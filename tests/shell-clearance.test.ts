import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const source = ts.transpileModule(readFileSync('src/client/views/Navigation.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

type EffectRecord = { deps?: unknown[]; cleanup?: () => void };

function createHarness() {
  const properties = new Map<string, string>();
  let setCalls = 0;
  const effects: EffectRecord[] = [];
  let effectIndex = 0;
  let statusHeight = 35;
  let barHeight = 64;
  let mutationCallback: (() => void) | null = null;
  let mutationDisconnected = 0;
  let resizeDisconnected = 0;

  const elements: Record<string, { getBoundingClientRect: () => { height: number } }> = {
    '.bottom-navigation': { getBoundingClientRect: () => ({ height: barHeight }) },
    '.notice': { getBoundingClientRect: () => ({ height: 0 }) },
    '.shell-status': { getBoundingClientRect: () => ({ height: statusHeight }) },
  };
  const shell = {
    style: { minHeight: '' },
    getBoundingClientRect: () => ({ top: 0, bottom: 800 }),
    querySelector: (selector: string) => elements[selector] ?? null,
  };
  const document = {
    documentElement: {
      style: {
        setProperty: (name: string, value: string) => { setCalls += 1; properties.set(name, value); },
        getPropertyValue: (name: string) => properties.get(name) ?? '',
        removeProperty: (name: string) => { properties.delete(name); },
      },
    },
  };
  const windowObj = {
    innerHeight: 852,
    scrollY: 0,
    visualViewport: {
      scale: 1,
      height: 852,
      offsetTop: 0,
      addEventListener() {},
      removeEventListener() {},
    },
    addEventListener() {},
    removeEventListener() {},
  };
  class FakeResizeObserver {
    observe() {}
    disconnect() { resizeDisconnected++; }
  }
  class FakeMutationObserver {
    constructor(callback: () => void) { mutationCallback = callback; }
    observe() {}
    disconnect() { mutationDisconnected++; }
  }
  const hooks = {
    useLayoutEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const slot = effectIndex++;
      const previous = effects[slot];
      const changed = !previous || !deps || !previous.deps
        || deps.length !== previous.deps.length
        || deps.some((value, index) => !Object.is(value, previous.deps![index]));
      if (!changed) return;
      previous?.cleanup?.();
      const cleanup = effect();
      effects[slot] = { deps: deps ? [...deps] : undefined, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    },
  };
  const exports: Record<string, unknown> = {};
  runInNewContext(source, {
    exports,
    require: (name: string) => name === 'react' ? hooks : {},
    document,
    window: windowObj,
    scrollY: 0,
    innerHeight: 852,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: FakeMutationObserver,
  });
  const useShellClearance = exports.useShellClearance as typeof import('../src/client/views/Navigation').useShellClearance;
  const ref = { current: shell as unknown as HTMLElement };
  return {
    properties,
    setStatusHeight: (height: number) => { statusHeight = height; },
    setBarHeight: (height: number) => { barHeight = height; },
    triggerMutation: () => { mutationCallback?.(); },
    counts: () => ({ resizeDisconnected, mutationDisconnected, setCalls }),
    render: (active: boolean, notice: boolean, editing: boolean, location: string, status: string) => {
      effectIndex = 0;
      useShellClearance(ref, active, notice, editing, location, status);
    },
  };
}

describe('useShellClearance', () => {
  it('re-measures --status-height to 0px immediately when status changes without a ResizeObserver callback', () => {
    const harness = createHarness();
    harness.setStatusHeight(35);
    harness.render(true, false, false, 'workspace/s1', '0/0/');
    expect(harness.properties.get('--status-height')).toBe('35px');

    // Simulate .offline-banner unmounting so .shell-status switches to display: none without firing ResizeObserver.
    harness.setStatusHeight(0);
    harness.render(true, false, false, 'workspace/s1', '1/0/');
    expect(harness.properties.get('--status-height')).toBe('0px');
  });

  it('re-measures --status-height when .shell-status children mutate even if ResizeObserver is silent', () => {
    const harness = createHarness();
    harness.setStatusHeight(35);
    harness.render(true, false, false, 'workspace/s1', '0/0/');
    expect(harness.properties.get('--status-height')).toBe('35px');

    harness.setStatusHeight(0);
    harness.triggerMutation();
    expect(harness.properties.get('--status-height')).toBe('0px');

    harness.setStatusHeight(48);
    harness.triggerMutation();
    expect(harness.properties.get('--status-height')).toBe('48px');
  });

  it('clears shell CSS variables and disconnects observers when leaving the shell', () => {
    const harness = createHarness();
    harness.setStatusHeight(35);
    harness.render(true, false, false, 'workspace/s1', '0/0/');
    expect(harness.properties.get('--status-height')).toBe('35px');

    harness.render(false, false, false, 'workspace/s1', '0/0/');
    expect(harness.properties.has('--status-height')).toBe(false);
    expect(harness.properties.has('--bar-height')).toBe(false);
    expect(harness.counts()).toEqual({ resizeDisconnected: 1, mutationDisconnected: 1, setCalls: 4 });
  });

  it('skips redundant root CSS variable writes when measured heights are unchanged', () => {
    const harness = createHarness();
    harness.setStatusHeight(35);
    harness.render(true, false, false, 'workspace/s1', '0/0/');
    const afterFirst = harness.counts().setCalls;
    expect(afterFirst).toBe(4);

    // Repeating measurement with identical heights writes zero properties, avoiding full-document style invalidation.
    harness.triggerMutation();
    harness.render(true, false, false, 'workspace/s1', '0/0/');
    expect(harness.counts().setCalls).toBe(afterFirst);

    harness.setStatusHeight(0);
    harness.triggerMutation();
    expect(harness.counts().setCalls).toBe(afterFirst + 1);
  });
});
