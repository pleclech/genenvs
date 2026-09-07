import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateEnv, makeConfig, makeEnv, type } from "./index";

const Schema = type({ value: "unknown" });

function createConfig(
  value: unknown,
  options: {
    file?: string;
    dirs?: string[];
    keys?: string[];
  } = {},
) {
  const env = makeEnv(Schema, { value });

  return makeConfig(env, {
    file: options.file ?? "config.env",
    dirs: options.dirs ?? ["nested"],
    keys: (options.keys ?? [".value"]) as ".value"[],
  });
}

async function generate(
  baseDir: string,
  config: ReturnType<typeof createConfig>,
  options: { dryRun?: boolean; flat?: boolean } = {},
) {
  return generateEnv(
    options.dryRun ?? false,
    "test",
    config,
    "  ",
    path.join(baseDir, "test.env.ts"),
    baseDir,
    undefined,
    true,
    undefined,
    options.flat ?? false,
  );
}

describe("generation destination safety", () => {
  test("writes nested destinations inside the output root", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-output-"));

    await generate(outputRoot, createConfig("safe"));

    expect(
      await readFile(path.join(outputRoot, "nested/config.env"), "utf8"),
    ).toBe('VALUE="safe"\n');
  });

  test("rejects absolute, traversing, and sibling-prefix destinations", async () => {
    const parent = await mkdtemp(joinTmp("genenvs-parent-"));
    const outputRoot = path.join(parent, "output");
    const sibling = path.join(parent, "output-copy");

    const unsafeConfigs = [
      createConfig("unsafe", { dirs: [sibling] }),
      createConfig("unsafe", {
        file: path.join(sibling, "config.env"),
        dirs: ["."],
      }),
      createConfig("unsafe", { dirs: ["../outside"] }),
      createConfig("unsafe", { dirs: ["../output-copy"] }),
      createConfig("unsafe", { file: "../../outside.env", dirs: ["."] }),
    ];

    for (const config of unsafeConfigs) {
      await expect(generate(outputRoot, config)).rejects.toThrow(
        /must be inside the output root|must be relative/,
      );
    }
  });

  test("keeps rebased and flat destinations inside their effective roots", async () => {
    const parent = await mkdtemp(joinTmp("genenvs-rebase-"));
    const nestedRoot = path.join(parent, "nested-root");
    const flatRoot = path.join(parent, "flat-root");

    await generate(nestedRoot, createConfig("nested", { dirs: ["app"] }));
    await generate(flatRoot, createConfig("flat", { dirs: ["ignored"] }), {
      flat: true,
    });

    expect(
      await readFile(path.join(nestedRoot, "app/config.env"), "utf8"),
    ).toBe('VALUE="nested"\n');
    expect(await readFile(path.join(flatRoot, "config.env"), "utf8")).toBe(
      'VALUE="flat"\n',
    );
  });

  test("validates dry runs and real generation identically", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-dry-run-"));
    const unsafe = createConfig("unsafe", { dirs: ["../outside"] });

    const errors: string[] = [];
    for (const dryRun of [true, false]) {
      try {
        await generate(outputRoot, unsafe, { dryRun });
      } catch (error) {
        errors.push((error as Error).message);
      }
    }

    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(errors[1]);
  });

  test("preflights every target before truncating an existing file", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-preflight-"));
    const target = path.join(outputRoot, "config.env");
    await writeFile(target, "keep me");

    const valid = createConfig("safe", { dirs: ["."] });
    const invalid = createConfig("unsafe", {
      file: "invalid.extension",
      dirs: ["."],
    });
    const newTarget = createConfig("safe", {
      file: "new.env",
      dirs: ["."],
    });
    valid.paths.push(...newTarget.paths, ...invalid.paths);

    await expect(generate(outputRoot, valid)).rejects.toThrow(
      "unknown extension",
    );
    expect(await readFile(target, "utf8")).toBe("keep me");
    expect(await Bun.file(path.join(outputRoot, "new.env")).exists()).toBe(
      false,
    );
  });

  test("missing selections and unsupported values do not truncate targets", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-values-"));
    const target = path.join(outputRoot, "config.env");

    for (const invalid of [
      createConfig("safe", { dirs: ["."], keys: [".missing"] }),
      createConfig(Object.assign({}, { self: null }), { dirs: ["."] }),
    ]) {
      await writeFile(target, "keep me");
      if (
        typeof invalid.env.value === "object" &&
        invalid.env.value !== null &&
        "self" in invalid.env.value
      ) {
        (invalid.env.value as { self: unknown }).self = invalid.env.value;
      }

      await expect(generate(outputRoot, invalid)).rejects.toThrow();
      expect(await readFile(target, "utf8")).toBe("keep me");
    }
  });
});

function joinTmp(prefix: string): string {
  return path.join(tmpdir(), prefix);
}
