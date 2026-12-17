// Decode tmux's ANSI capture with xterm, then paint its cells using Ghostty's fonts and palette.
import { spawnSync } from "node:child_process";
import xterm from "@xterm/headless";
import sharp from "sharp";

const ghostty = spawnSync("ghostty", ["+show-config", "--changes-only=false"], { encoding: "utf8" });
const settings = new Map<string, string>();
const palette = [
	"#000000",
	"#cd0000",
	"#00cd00",
	"#cdcd00",
	"#0000ee",
	"#cd00cd",
	"#00cdcd",
	"#e5e5e5",
	"#7f7f7f",
	"#ff0000",
	"#00ff00",
	"#ffff00",
	"#5c5cff",
	"#ff00ff",
	"#00ffff",
	"#ffffff",
];
for (const line of (ghostty.stdout ?? "").split("\n")) {
	const match = line.match(/^([\w-]+) = (.+)$/);
	if (!match) continue;
	const [, key, value] = match;
	if (key === "palette") {
		const [index, color] = value.split("=");
		palette[Number(index)] = color;
	} else if (!settings.has(key)) settings.set(key, value);
}
const background = settings.get("background") ?? "#000000";
const foreground = settings.get("foreground") ?? "#ffffff";
const font = settings.get("font-family") ?? "monospace";
const size = (Number(settings.get("font-size") ?? 12) * 96) / 72;
const cellWidth = Math.round(size * 0.6);
const cellHeight = Math.round(size * 1.25);

function color(value: number, rgb: boolean): string {
	if (rgb) return `#${value.toString(16).padStart(6, "0")}`;
	if (palette[value]) return palette[value];
	if (value >= 232) {
		const gray = 8 + (value - 232) * 10;
		return `rgb(${gray},${gray},${gray})`;
	}
	const cube = [0, 95, 135, 175, 215, 255];
	const index = value - 16;
	return `rgb(${cube[Math.floor(index / 36)]},${cube[Math.floor(index / 6) % 6]},${cube[index % 6]})`;
}

function escapeXml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export async function renderPng(capture: string, cols: number, rows: number, path: string): Promise<void> {
	const terminal = new xterm.Terminal({ cols, rows, convertEol: true, allowProposedApi: true });
	const rects = [`<rect width="100%" height="100%" fill="${background}"/>`];
	const text: string[] = [];
	try {
		// The last newline belongs to capture-pane, not to the screen.
		await new Promise<void>((done) => terminal.write(capture.replace(/\n$/, ""), done));
		for (let row = 0; row < rows; row++) {
			const line = terminal.buffer.active.getLine(row);
			if (!line) continue;
			for (let col = 0; col < cols; col++) {
				const cell = line.getCell(col);
				if (!cell || !cell.getWidth()) continue;
				let fg = cell.isFgDefault() ? foreground : color(cell.getFgColor(), cell.isFgRGB());
				let bg = cell.isBgDefault() ? background : color(cell.getBgColor(), cell.isBgRGB());
				if (cell.isInverse()) [fg, bg] = [bg, fg];
				const x = col * cellWidth;
				const y = row * cellHeight;
				if (bg !== background)
					rects.push(
						`<rect x="${x}" y="${y}" width="${cell.getWidth() * cellWidth}" height="${cellHeight}" fill="${bg}"/>`,
					);
				const chars = cell.getChars();
				if (!chars || chars === " " || cell.isInvisible()) continue;
				const family = `font-family${cell.isBold() ? "-bold" : ""}${cell.isItalic() ? "-italic" : ""}`;
				const style = [
					`font-family="${escapeXml(settings.get(family) ?? font)}"`,
					cell.isBold() && 'font-weight="bold"',
					cell.isItalic() && 'font-style="italic"',
					cell.isDim() && `opacity="${Number(settings.get("faint-opacity") ?? 0.5)}"`,
					cell.isUnderline()
						? 'text-decoration="underline"'
						: cell.isStrikethrough() && 'text-decoration="line-through"',
				]
					.filter(Boolean)
					.join(" ");
				text.push(
					`<text x="${x}" y="${y + Math.round(cellHeight * 0.75)}" fill="${fg}" ${style}>${escapeXml(chars)}</text>`,
				);
			}
		}
	} finally {
		terminal.dispose();
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cols * cellWidth}" height="${rows * cellHeight}" font-size="${size}">${rects.join("")}${text.join("")}</svg>`;
	await sharp(Buffer.from(svg)).png().toFile(path);
}
