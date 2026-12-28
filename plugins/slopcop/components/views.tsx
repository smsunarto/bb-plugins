import { Badge } from "@bb-plugins/ui/badge";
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
        className="max-w-full max-md:h-auto pointer-coarse:h-auto"
      >
        {(["reviews", "rules", "activity"] as const).map((value) => {
          const count = value === "reviews" ? undefined : counts?.[value];
          return (
            <TabsTrigger
              key={value}
              value={value}
              className="min-w-11 flex-auto capitalize max-md:h-11 pointer-coarse:h-11"
            >
              <span className="truncate" title={value}>
                {value}
              </span>
              {count === undefined ? null : (
                <Badge
                  variant="count"
                  aria-hidden={count === null}
                  className={
                    count === null ? "invisible min-w-8 max-md:hidden" : "min-w-8 max-md:hidden"
                  }
                >
                  {count?.toLocaleString()}
                </Badge>
              )}
            </TabsTrigger>
          );
        })}
      </TabsList>
    </Tabs>
  );
}
