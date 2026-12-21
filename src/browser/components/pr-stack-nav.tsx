import {
  ChevronLeft,
  ChevronRight,
  Circle,
  GitPullRequest,
  Layers,
} from "lucide-react";
import { cn } from "../cn";
import { usePRStack, type PRStack } from "../contexts/github";
import { useOpenPRReviewTab } from "../contexts/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";

const STACK_STATE_COLOR: Record<PRStack["members"][number]["state"], string> = {
  open: "text-green-500",
  draft: "text-muted-foreground",
  merged: "text-purple-500",
  closed: "text-red-500",
};

// Moves between the PRs of a stack; renders nothing for unstacked PRs
export function StackNav({
  owner,
  repo,
  number,
}: {
  owner: string;
  repo: string;
  number: number;
}) {
  const stack = usePRStack(owner, repo, number);
  const openPR = useOpenPRReviewTab();
  if (!stack) return null;

  const { members, position } = stack;
  const below = members[position - 2];
  const above = members[position];
  const open = (m: PRStack["members"][number]) =>
    openPR(m.owner, m.repo, m.number, m.title);

  const stepClass =
    "p-1 rounded hover:bg-teal-500/20 disabled:opacity-30 disabled:hover:bg-transparent";

  return (
    <div className="ml-auto flex items-center shrink-0 text-teal-600 dark:text-teal-400">
      <button
        className={stepClass}
        disabled={!below}
        onClick={() => below && open(below)}
        title={below ? `Down the stack: #${below.number}` : undefined}
      >
        <ChevronLeft className="w-4 h-4" />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            className="flex items-center gap-1.5 sm:gap-2 px-2 py-2 text-sm font-medium border-b-2 border-transparent hover:border-teal-500/50 transition-colors whitespace-nowrap"
            title="Stacked pull requests"
          >
            <Layers className="w-4 h-4" />
            <span className="hidden xs:inline sm:inline">Stack</span>
            <span className="px-1.5 py-0.5 text-xs rounded-full bg-teal-500/15 font-mono">
              {position}/{members.length}
            </span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-[360px] max-w-[calc(100vw-1rem)]"
        >
          <DropdownMenuLabel className="flex items-center justify-between text-xs">
            <span>Stack</span>
            <span className="font-normal text-muted-foreground">
              {members.length} pull requests
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {[...members].reverse().map((m, i) => {
            const current = m.number === number;
            return (
              <DropdownMenuItem
                key={m.number}
                onSelect={() => open(m)}
                className={cn("gap-2.5 py-1.5", current && "bg-accent")}
              >
                {current && (
                  <span className="absolute left-0 inset-y-1 w-0.5 rounded-full bg-teal-500" />
                )}
                <StackRail top={i > 0}>
                  <GitPullRequest
                    className={cn("w-3.5 h-3.5", STACK_STATE_COLOR[m.state])}
                  />
                </StackRail>
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      "truncate text-xs",
                      current ? "font-semibold" : "font-medium"
                    )}
                  >
                    {m.title}
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    #{m.number} · {m.headRefName}
                  </div>
                </div>
              </DropdownMenuItem>
            );
          })}
          <div className="flex items-center gap-2.5 px-2 py-1.5">
            <StackRail top bottom={false}>
              <Circle className="w-3 h-3 text-muted-foreground" />
            </StackRail>
            <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 font-mono text-[11px] truncate">
              {members[0].baseRefName}
            </span>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        className={stepClass}
        disabled={!above}
        onClick={() => above && open(above)}
        title={above ? `Up the stack: #${above.number}` : undefined}
      >
        <ChevronRight className="w-4 h-4" />
      </button>
    </div>
  );
}

// Icon column whose line segments join neighboring rows into one rail
function StackRail({
  top,
  bottom = true,
  children,
}: {
  top: boolean;
  bottom?: boolean;
  children: React.ReactNode;
}) {
  const line = "w-px flex-1 bg-border";
  return (
    <div className="-my-1.5 self-stretch flex w-3.5 shrink-0 flex-col items-center">
      <span className={cn(line, !top && "invisible")} />
      <span className="py-1">{children}</span>
      <span className={cn(line, !bottom && "invisible")} />
    </div>
  );
}
