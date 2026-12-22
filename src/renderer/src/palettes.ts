/** Colour themes. Each has a dark and a light variant in styles/palettes.css; 'orbyte' is the built-in look. */
export const PALETTES = [
  { id: 'orbyte', label: 'Orbyte' },
  { id: 'catppuccin', label: 'Catppuccin' },
  { id: 'tokyo-night', label: 'Tokyo Night' },
  { id: 'rose-pine', label: 'Rosé Pine' },
  { id: 'nord', label: 'Nord' },
  { id: 'gruvbox', label: 'Gruvbox' },
  { id: 'dracula', label: 'Dracula' },
  { id: 'everforest', label: 'Everforest' },
] as const;
export type Palette = (typeof PALETTES)[number]['id'];
