/**
 * Return `target` with `check()` run immediately before each named method.
 * Other properties pass through, bound to `target`. A check that throws stops
 * the call before it starts.
 */
export function checkedWrites<T extends object>(target: T, writes: readonly (keyof T & string)[], check: () => void): T {
  const checked = new Set<PropertyKey>(writes);
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== 'function') return value;
      if (!checked.has(property)) return value.bind(object);
      return (...args: unknown[]) => {
        check();
        return value.apply(object, args);
      };
    },
  });
}
