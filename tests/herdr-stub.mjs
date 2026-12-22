// module.register hook: resolve "herdr" to this same file.
export function resolve(specifier, context, nextResolve) {
  if (specifier === "herdr") {
    return { url: import.meta.url, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export const stub = {
  calls: [],
  execImpl: async () => ({ code: 1, stdout: "", stderr: "" }),
  hcImpl: async () => ({ code: 0, stdout: "" }),
  readTextFileImpl: async () => {
    const e = new Error("ENOENT");
    e.code = "ENOENT";
    throw e;
  },
  appHomeValue: "/tmp/apphome",
  homeValue: "/tmp/home",
};

export function reset(overrides = {}) {
  stub.calls = [];
  stub.execImpl = overrides.execImpl ?? (async () => ({ code: 1, stdout: "", stderr: "" }));
  stub.hcImpl = overrides.hcImpl ?? (async () => ({ code: 0, stdout: "" }));
  stub.readTextFileImpl = overrides.readTextFileImpl ?? (async () => {
    const e = new Error("ENOENT");
    e.code = "ENOENT";
    throw e;
  });
  stub.appHomeValue = overrides.appHomeValue ?? "/tmp/apphome";
  stub.homeValue = overrides.homeValue ?? "/tmp/home";
}

export async function exec(...args) {
  stub.calls.push({ fn: "exec", args });
  return stub.execImpl(...args);
}

export async function hc(...args) {
  stub.calls.push({ fn: "hc", args });
  return stub.hcImpl(...args);
}

export function appHome() {
  return stub.appHomeValue;
}

export function home() {
  return stub.homeValue;
}

export async function readTextFile(...args) {
  stub.calls.push({ fn: "readTextFile", args });
  return stub.readTextFileImpl(...args);
}
