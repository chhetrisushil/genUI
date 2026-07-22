import { Box, Text } from "ink";
import { KEYMAP } from "../keymap.js";
import { theme } from "../theme.js";

// Full-screen cheatsheet rendered from the single keymap source of truth.
export function HelpOverlay(): React.ReactElement {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.accent}
      paddingX={2}
      paddingY={1}
    >
      <Text bold color={theme.accent}>
        GenUI TUI — keys
      </Text>
      <Box flexDirection="row" flexWrap="wrap">
        {KEYMAP.map((section) => (
          <Box key={section.title} flexDirection="column" width={40} marginTop={1} marginRight={2}>
            <Text bold color={theme.text}>
              {section.title}
            </Text>
            {section.keys.map((k) => (
              <Box key={k.keys}>
                <Text color={theme.accent}>{k.keys.padEnd(14)}</Text>
                <Text color={theme.dim}>{k.desc}</Text>
              </Box>
            ))}
          </Box>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>press ? or Esc to close</Text>
      </Box>
    </Box>
  );
}
