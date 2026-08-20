import { Box, Text } from "ink";
import { t } from "../i18n.js";
import { keymap } from "../keymap.js";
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
        {t("GenUI TUI — keys")}
      </Text>
      <Box flexDirection="row" flexWrap="wrap">
        {keymap().map((section) => (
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
        <Text color={theme.dim}>{t("press ? or Esc to close")}</Text>
      </Box>
    </Box>
  );
}
