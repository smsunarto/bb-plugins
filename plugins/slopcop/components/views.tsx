import { Tabs, TabsList, TabsTrigger } from "@bb-plugins/ui/tabs";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";

type AdminTab = "rules" | "activity";

export function SlopCopViews({
  active,
  counts,
}: {
  active: AdminTab | "reviews";
  counts?: Record<AdminTab, number | null>;
}) {
  const navigate = useBbNavigate();
  return (
    <Tabs
      className="min-w-0 max-w-full"
      value={active}
      activationMode="manual"
      onValueChange={(value) => {
        navigate.toPluginPanel("slopcop", { subPath: value === "rules" ? "" : value });
      }}
    >
      <TabsList
        aria-label="SlopCop views"
        className="h-8 max-w-full gap-0.5 bg-transparent p-0 max-md:h-auto pointer-coarse:h-auto"
      >
        {(["reviews", "rules", "activity"] as const).map((value) => {
          const count = value === "reviews" ? undefined : counts?.[value];
          return (
            <TabsTrigger
              key={value}
              value={value}
              className="h-7 min-w-11 flex-auto px-2.5 py-0 capitalize transition-colors hover:bg-state-hover data-[state=active]:bg-surface-selected data-[state=active]:shadow-none max-md:h-11 pointer-coarse:h-11"
            >
              <span className="truncate" title={value}>
                {value}
              </span>
              {count === undefined ? null : (
                <span
                  data-slot="count"
                  aria-hidden={count === null}
                  className="min-w-4 text-left text-xs font-normal text-muted-foreground tabular-nums max-md:hidden"
                >
                  {count?.toLocaleString()}
                </span>
              )}
            </TabsTrigger>
          );
        })}
      </TabsList>
    </Tabs>
  );
}
