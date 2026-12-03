import {
  BookOpen,
  Briefcase,
  Code2,
  Cpu,
  Database,
  Folder,
  Globe,
  Home,
  Rocket,
  Server,
  Sparkles,
  Terminal,
} from 'lucide-react';

export const PROJECT_ICONS = [
  { id: 'folder', label: 'Folder', Icon: Folder },
  { id: 'server', label: 'Server', Icon: Server },
  { id: 'code', label: 'Code', Icon: Code2 },
  { id: 'cpu', label: 'CPU', Icon: Cpu },
  { id: 'briefcase', label: 'Work', Icon: Briefcase },
  { id: 'home', label: 'Home', Icon: Home },
  { id: 'rocket', label: 'Rocket', Icon: Rocket },
  { id: 'globe', label: 'Web', Icon: Globe },
  { id: 'database', label: 'Data', Icon: Database },
  { id: 'terminal', label: 'CLI', Icon: Terminal },
  { id: 'book', label: 'Docs', Icon: BookOpen },
  { id: 'sparkles', label: 'AI', Icon: Sparkles },
] as const;

export const PROJECT_COLORS = [
  '#6366f1', // indigo
  '#10b981', // emerald
  '#0ea5e9', // sky
  '#f59e0b', // amber
  '#ec4899', // pink
  '#8b5cf6', // violet
  '#ef4444', // rose
  '#14b8a6', // teal
] as const;

export function ProjectIcon({
  icon,
  color,
  className = 'h-4 w-4',
}: {
  icon?: string | null;
  color?: string | null;
  className?: string;
}) {
  const entry = PROJECT_ICONS.find((i) => i.id === icon) ?? PROJECT_ICONS[0];
  const Icon = entry.Icon;
  return <Icon className={className} style={color ? { color } : undefined} />;
}
