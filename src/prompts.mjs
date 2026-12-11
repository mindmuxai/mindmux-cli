import { checkbox, input, select } from '@inquirer/prompts';

// Keep terminal UI on stderr so stdout remains machine-readable JSON.
export function createSetupPrompts(context = { input: process.stdin, output: process.stderr }) {
  const choose = (message, choices, initial) => select({ message, choices, default: initial, pageSize: 10 }, context);
  return {
    agents: async installed => {
      const detected = new Set(installed);
      const agents = [
        ['Claude Code', 'claude-code'], ['Codex', 'codex'],
        ['OpenCode 2.x', 'opencode'], ['Antigravity CLI', 'antigravity'],
      ];
      const selected = await checkbox({
        message: 'Which agents should be connected?',
        choices: agents.map(([name, value]) => ({
          name: detected.has(value) ? `${name} (detected)` : name,
          short: name, value, checked: detected.has(value),
        })),
        validate: choices => choices.length > 0 || 'Select at least one agent.',
        pageSize: 10,
      }, context);
      // Keep the setup/--agent contract independent of the terminal widget.
      return selected.join(',');
    },
    choose,
    confirm: message => choose(message, [
      { name: 'Cancel', value: false },
      { name: 'Confirm', value: true },
    ], false),
    projectName: (projects, suggestedName) => input({
      message: 'New Project name:',
      ...(suggestedName ? { default: suggestedName } : {}),
      theme: { validationFailureMode: 'clear' },
      validate: value => {
        const name = value.trim();
        if (!name) return 'Enter a Project name.';
        if (name.length > 200) return 'Use at most 200 characters.';
        if (projects.some(project => project.name.trim().toLowerCase() === name.toLowerCase())) {
          return 'A Project with this name already exists. Choose another name or select the existing Project.';
        }
        return true;
      },
    }, context).then(value => value.trim()),
  };
}
