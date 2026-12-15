export function splitLinesForDiff(content: string): string[] {
  if (content === "") return [];
  return content.endsWith("\n")
    ? content.slice(0, -1).split("\n")
    : content.split("\n");
}

export function printDiffContent(prefix: "-" | "+", content: string): void {
  for (const line of splitLinesForDiff(content)) {
    console.log(`${prefix}${line}`);
  }
}

type DiffOp = {
  kind: "equal" | "delete" | "insert";
  line: string;
  leftLine: number;
  rightLine: number;
};

function computeDiffOps(
  leftLines: readonly string[],
  rightLines: readonly string[],
): DiffOp[] {
  let prefixLen = 0;
  const maxPrefix = Math.min(leftLines.length, rightLines.length);
  while (
    prefixLen < maxPrefix &&
    leftLines[prefixLen] === rightLines[prefixLen]
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffix = Math.min(
    leftLines.length - prefixLen,
    rightLines.length - prefixLen,
  );
  while (
    suffixLen < maxSuffix &&
    leftLines[leftLines.length - 1 - suffixLen] ===
      rightLines[rightLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({
      kind: "equal",
      line: leftLines[i],
      leftLine: i + 1,
      rightLine: i + 1,
    });
  }

  const midLeft = leftLines.slice(prefixLen, leftLines.length - suffixLen);
  const midRight = rightLines.slice(prefixLen, rightLines.length - suffixLen);
  const n = midLeft.length;
  const m = midRight.length;

  if ((n + 1) * (m + 1) > 2_000_000) {
    for (let i = 0; i < n; i++) {
      ops.push({
        kind: "delete",
        line: midLeft[i],
        leftLine: prefixLen + i + 1,
        rightLine: prefixLen,
      });
    }
    for (let j = 0; j < m; j++) {
      ops.push({
        kind: "insert",
        line: midRight[j],
        leftLine: prefixLen + n,
        rightLine: prefixLen + j + 1,
      });
    }
  } else {
    const dp = new Int32Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midLeft[i] === midRight[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midLeft[i] === midRight[j]) {
        ops.push({
          kind: "equal",
          line: midLeft[i],
          leftLine: prefixLen + i + 1,
          rightLine: prefixLen + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({
          kind: "delete",
          line: midLeft[i],
          leftLine: prefixLen + i + 1,
          rightLine: prefixLen + j,
        });
        i++;
      } else {
        ops.push({
          kind: "insert",
          line: midRight[j],
          leftLine: prefixLen + i,
          rightLine: prefixLen + j + 1,
        });
        j++;
      }
    }
    while (i < n) {
      ops.push({
        kind: "delete",
        line: midLeft[i],
        leftLine: prefixLen + i + 1,
        rightLine: prefixLen + j,
      });
      i++;
    }
    while (j < m) {
      ops.push({
        kind: "insert",
        line: midRight[j],
        leftLine: prefixLen + i,
        rightLine: prefixLen + j + 1,
      });
      j++;
    }
  }

  for (let k = 0; k < suffixLen; k++) {
    const li = leftLines.length - suffixLen + k;
    const ri = rightLines.length - suffixLen + k;
    ops.push({
      kind: "equal",
      line: leftLines[li],
      leftLine: li + 1,
      rightLine: ri + 1,
    });
  }

  return ops;
}

export function printUnifiedHunkDiff(
  leftContent: string,
  rightContent: string,
  context = 3,
): void {
  const leftLines = splitLinesForDiff(leftContent);
  const rightLines = splitLinesForDiff(rightContent);
  const ops = computeDiffOps(leftLines, rightLines);
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "equal") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) {
    if (leftContent !== rightContent && leftLines.length > 0) {
      const lastIdx = leftLines.length - 1;
      console.log(`@@ -${lastIdx + 1},1 +${lastIdx + 1},1 @@`);
      console.log(`-${leftLines[lastIdx]}`);
      if (!leftContent.endsWith("\n")) {
        console.log("\\ No newline at end of file");
      }
      console.log(`+${rightLines[lastIdx]}`);
      if (!rightContent.endsWith("\n")) {
        console.log("\\ No newline at end of file");
      }
    }
    return;
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    const leftCount = slice.filter((op) => op.kind !== "insert").length;
    const rightCount = slice.filter((op) => op.kind !== "delete").length;
    const firstLeft = slice.find((op) => op.kind !== "insert");
    const firstRight = slice.find((op) => op.kind !== "delete");
    const leftStart =
      leftCount === 0 ? slice[0].leftLine : (firstLeft?.leftLine ?? 1);
    const rightStart =
      rightCount === 0 ? slice[0].rightLine : (firstRight?.rightLine ?? 1);
    console.log(
      `@@ -${leftStart},${leftCount} +${rightStart},${rightCount} @@`,
    );
    for (const op of slice) {
      const prefix =
        op.kind === "equal" ? " " : op.kind === "delete" ? "-" : "+";
      console.log(`${prefix}${op.line}`);
    }
  }
}
