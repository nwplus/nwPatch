const stub = new URL("./api-target-load.ts", import.meta.url).href;

export function resolve(specifier, context, next) {
  const fromStub = context.parentURL === stub;
  if (specifier === "@nwplus/hotfix-targets/load" && !fromStub) {
    return { url: stub, shortCircuit: true };
  }
  return next(specifier, context);
}
