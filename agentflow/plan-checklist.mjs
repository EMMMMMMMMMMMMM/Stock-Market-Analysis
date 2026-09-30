/** 读取真实 Markdown Checklist；代码块示例不作为计划待办。 */
export function parsePlanChecklist(markdown) {
  const items = [];
  const ancestors = [];
  let fence = null;

  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const whitespace = line.match(/^[ \t]*/)[0];
    const content = line.slice(whitespace.length);

    // 围栏内容全部跳过；关闭围栏必须同种字符，且长度不小于开启围栏。
    if (fence) {
      const closing = content.match(/^(`+|~+)[ \t]*$/);
      if (closing && closing[1][0] === fence.character && closing[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (!content.trim()) continue;

    const indent = indentationWidth(whitespace);
    while (ancestors.length && indent <= ancestors.at(-1).indent) ancestors.pop();
    const parentContentIndent = ancestors.at(-1)?.contentIndent ?? 0;

    // 列表内容缩进内仍可有合法子项；额外四列缩进才视为代码示例。
    if (indent - parentContentIndent >= 4) continue;

    fence = openingFence(content);
    if (fence) continue;

    const list = content.match(/^([-+*]|\d+[.)])([ \t]+)(.*)$/);
    if (!list) continue;
    const contentIndent = indentationWidth(`${whitespace}${list[1]}${list[2]}`);
    const isIndentedCode = contentIndent - indent - list[1].length > 4;
    ancestors.push({
      indent,
      contentIndent: isIndentedCode ? indent + list[1].length + 1 : contentIndent,
    });
    if (isIndentedCode) continue;
    fence = openingFence(list[3]);
    if (fence) continue;
    const checkbox = list[3].match(/^\[([ xX])\](?:[ \t]+(.*)|$)/);
    if (!checkbox) continue;
    items.push({ line: index + 1, checked: checkbox[1] !== " ", text: checkbox[2] || "" });
  }

  return { items, pendingCount: items.filter((item) => !item.checked).length };
}

/** 围栏也可紧跟列表标记开启；反引号围栏的信息字符串不能含反引号。 */
function openingFence(content) {
  const opening = content.match(/^(`{3,}|~{3,})(.*)$/);
  if (!opening || (opening[1][0] === "`" && opening[2].includes("`"))) return null;
  return { character: opening[1][0], length: opening[1].length };
}

/** 制表符按 Markdown 的四列制表位计算，保留嵌套列表与缩进代码的边界。 */
function indentationWidth(prefix) {
  let width = 0;
  for (const character of prefix) {
    width += character === "\t" ? 4 - (width % 4) : 1;
  }
  return width;
}
