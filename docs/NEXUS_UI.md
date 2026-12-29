# Nexus terminal UI

The MC main menu is the default terminal interface. Running `mcmd`, `mcmd menu`, or `mcmd ui` opens the main menu, where Nexus, External Agents, and Tools are selectable sections. `mcmd nexus` opens the Nexus chats screen directly; `mcmd start` starts the background service without opening an interface.

## Integrated sections

- `t`: open the existing Tools interface for service status, logs, restart and stop controls.
- `e`: open External Agents to inspect optional local agent integrations.
- Leaving either section returns to the same Nexus screen. The parent pauses its input and restores the terminal around the child UI, preventing competing key readers.


The Nexus UI is launched as a child process from the MC main menu. Before spawning a child UI, the parent restores terminal mode and pauses its own stdin reader so it cannot compete with the child for keypresses. When the child exits, the parent restores raw mode, resumes stdin, and redraws the menu.

## Navigation

- Up/down arrows or j/k: select a chat. The visible list scrolls to keep the selected chat in view.
- Enter: open that chat’s dedicated menu. Each chat menu shows only that session’s identity, state, activity, task, checkpoint, controls, and conversation.
- Inside a chat menu, m composes a direct message to that chat; Enter sends, Escape cancels. Up/down and Page Up/Down browse its message history.
- b or q: return from a chat menu to the chat list; q from the list exits Nexus.
- p / u: request pause / resume at the agent's next heartbeat.
- s: request a graceful stop; x: request an urgent stop. Confirm with y.
- Page Up / Page Down: browse older / newer messages.
- r: refresh; q or Escape: return to the main menu.

Rapid batched key input is parsed sequentially, including repeated ANSI arrow sequences. Unread counts are shown inline in the chat list.

## Visual system (2026-12-26)

All four terminal screens now share `src/terminal-ui/theme.ts`: a consistent framed Myriad Commander masthead, section dividers, cyan-accented headings, high-contrast selected rows, and compact status/footer treatments. Main Menu is presented as the Command Deck; Tools as Operations; External Agents as Agent Dock; Nexus remains the multi-chat command center. The individual chat workspace uses the same header, status treatment, and conversation hierarchy. Selection redraws remain coalesced; the main menu and Tools update only the changed rows and selected-action panel instead of repainting the full screen. The shared theme adds no background polling or terminal animation.

## Readability and layout

The Nexus chat selector and per-chat workspace use a high-contrast palette with bright section labels, distinct sender colors, and status colors (green for working, yellow for waiting/paused, red for stop requests). Conversation messages are separated by blank lines, metadata is grouped under clear labels, and controls are written as short key/action pairs. The layout adapts to narrow phone terminals without printing literal escape text. When the Android keyboard reduces the terminal height to 30 rows or fewer, the chat workspace switches to a compact header, keeps the chat state and current activity visible, and gives the remaining rows to recent conversation messages. Controls and status stay anchored at the bottom so the conversation is not pushed off-screen. Chat selection ignores Up/Down input at either end of the list, and rapid key-repeat bursts are coalesced for 35 ms so only the final selected chat triggers a conversation read and redraw. Message timestamps share a cached locale formatter rather than constructing one formatter per message on every redraw. Terminal resize events use a shared 220 ms trailing debounce across the main menu, Tools, Nexus, and External Agents. The handler compares the final row/column dimensions with the last rendered size and skips duplicate resize notifications, so Android keyboard/viewport animations produce one redraw only after the dimensions settle. Parent screens detach their resize listener while a child screen is active, then reattach it on return.

## Startup screen

Nexus opens with a short animated boot screen that reports real startup stages: terminal setup, chat registry loading, and recent-message loading. It leaves the boot screen as soon as the selected conversation is ready, or immediately exposes the normal UI if the registry is empty or startup encounters an error. The spinner updates only its character rather than clearing and repainting the full screen, keeping startup animation lightweight. It does not use a fake percentage or delay entry just to show the animation.

## Refresh behavior

The UI polls the shared Nexus store every 2.5 seconds. Session-list refreshes are serialized; overlapping timer polls are skipped. Conversation history is fetched only when the selected session changes or its updatedAt changes. Stale conversation responses are ignored. Unchanged polls do not clear and redraw the terminal, avoiding needless flicker and work. Connection errors are shown and cleared when a later refresh succeeds.

Switching views does not wake a dormant GPT conversation. Direct messages are available on the recipient's next inbox check; continuation or re-invocation is a separate runtime responsibility.

The shared store is used by both the UI and MCP server; see NEXUS_HEARTBEAT.md for cross-process locking and persistence behavior.
