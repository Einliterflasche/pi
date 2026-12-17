# TUI previews

Run in a second terminal pane from the repository root:

```sh
npm run preview -- editor         # Isolated, editable prompt
npm run preview -- full           # Pi with a sample conversation
npm run preview -- full markdown  # Code block and list
npm run preview -- full tools     # Thinking, read and bash results
npm run preview -- full jobs      # Two simulated background jobs; press Down, then Enter
npm run preview -- full agents    # Jobs plus two live agents; Down, Enter opens the roster
npm run preview -- full errors    # Failed command
npm run preview -- full cancelled # Interrupted reply, tool and shell command
npm run preview -- full long      # 30 turns for scrolling
```

Press Ctrl+O to expand or collapse tool and shell output. Saving an imported source file restarts the preview and resets the fixture. Exit the full UI with Ctrl+D on an empty prompt, then press Ctrl+C to stop Node's watcher.

The full preview uses a temporary agent directory, ignores project resources and answers prompts with a local faux provider. The transcript's commands are display data. This is still the real CLI, not a sandbox: commands you type with `!` run on your machine.

## Multi-step screenshots

Run from the root with `tmux` installed. No graphical session or attached tmux client is needed.

```sh
npm run screenshot -- jobs                              # Built-in six-frame walkthrough
npm run screenshot -- jobs Down Enter Down Enter Delete Escape
npm run screenshot -- agents 'until:2 background jobs' 'text:main draft' 'Down Enter' 'Down Enter' 'text:hello scout' Enter 'Down Enter Enter'
npm run screenshot -- full 'text:/model' Enter Escape
npm run screenshot -- editor --size 64x15 'text: a draft' Home End
npm run screenshot -- jobs 'Down Enter Enter' 'until:stdout.log' wait:1500
```

The first argument selects `editor`, `full`, or a full preview scenario by name. Each run captures the initial screen and one PNG per subsequent argument in the same terminal. Use tmux key names, quote a group of keys to capture just its result, or use `text:`, `until:` (visible text, 15-second timeout), and `wait:` (milliseconds). Providing steps replaces the default jobs walkthrough.

PNGs are numbered in a new `.artifacts/screenshots/run-*` folder. Use `--out <directory>` for a fixed destination or `--size COLSxROWS` to change the default 100x32 grid. The renderer uses `ghostty +show-config` for fonts, point size, foreground, background, palette and dim opacity when available. It renders terminal cells, not Ghostty window chrome or Zellij borders. Without Ghostty it uses monospace and XTerm colors.

Edit `transcript.ts` to change the conversation. For an isolated component, add a mount function like `editor.ts` and register it in `main.ts`.
