# pi-nvim-transcript

![A pi session with the conversation shown in a Neovim buffer above the prompt](screenshot.jpg)

[Pi](https://github.com/earendil-works/pi) is the best harness, and neovim is the best editor.
I often found myself annoyed that I cant use neovim shortcuts in the LLM responses, so I made this repo.

## Installation:

Neovim must be installed first, with `nvim` on your `PATH`.

`npm install -g @prog-r-amer/pi-nvim-transcript`

## Changing settings

Env variables:

| Variable                   | Effect                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_NVIM_TRANSCRIPT_CLEAN` | Any non-empty value (even `0`) starts Neovim with `--clean`, without your config or plugins. Useful for telling whether your config causes a problem. |
| `PI_NVIM_TRANSCRIPT_DEBUG` | Any non-empty value (even `0`) writes a debug log. See [Logging](#logging).                                                                           |
| `COLORTERM`                | If it contains `truecolor` or `24bit`, Neovim gets `termguicolors`. Your terminal normally sets this.                                                 |

Highlight Groups:

| Group               | Colors                          | Default                  |
| ------------------- | ------------------------------- | ------------------------ |
| `PiUserBorder`      | the border around your messages | same as `DiagnosticInfo` |
| `PiAssistantBorder` | the border around pi's replies  | same as `DiagnosticOk`   |

Autocmd:

```lua
vim.api.nvim_create_autocmd("User", {
  pattern = "PiNvimTranscript",
  callback = function(ev)
    -- ev.data.buf and ev.data.win are the transcript's buffer and window.
    vim.wo[ev.data.win][0].foldlevel = 1 -- show tool calls open
    vim.keymap.del("n", "o", { buffer = ev.data.buf })
  end,
})
```

Register it while your config loads. Only pi-nvim-transcript triggers it, so plain Neovim ignores it.

## Logging

Nothing is logged by default. To write a debug log:

```sh
PI_NVIM_TRANSCRIPT_DEBUG=1 pi-nvim-transcript
```

It goes to `~/.pi/agent/pi-nvim-transcript.log`, or to the same file name in `PI_CODING_AGENT_DIR` if
you set that. Each line has a timestamp and the process ID. It records:

- startup (arguments, Node version, session ID), signals and exit code
- crashes and errors
- Neovim's error output and exit status
- agent events, including tool names, the first 200 characters of their arguments, and model errors

**The log can contain secrets**, so read it before you share it. It is only appended to and never
rotated, so delete it when you are done.

Without the variable, a crash is still printed to the terminal, but no log is kept. Reproduce the
problem with the variable set to get one.

## Copying

Copying works as your Neovim config says. A plain `y` reaches the system clipboard only with:

```lua
vim.opt.clipboard = "unnamedplus"
```

Without it, use `"+y`. Neovim picks the clipboard tool, such as `wl-copy`, `xclip`, `pbcopy` or
`tmux`. `:checkhealth vim.provider` shows which.

### OSC 52: over SSH or in a container

Without a clipboard tool, Neovim can ask your terminal to set the clipboard, if the terminal supports
OSC 52. You have to choose this yourself, as Neovim cannot detect it here:

```lua
vim.g.clipboard = "osc52"
```

- **Pasting:** `"+p` does not work with OSC 52: it waits, then gives up. Paste with your terminal's
  shortcut instead. With `unnamedplus`, this applies to a plain `p` too.
- **tmux:** it blocks OSC 52 by default. Add `set -s set-clipboard on` to `~/.tmux.conf`.
