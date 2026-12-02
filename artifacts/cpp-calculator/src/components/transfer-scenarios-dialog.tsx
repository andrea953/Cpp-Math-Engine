import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch, getListScenariosQueryKey } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";

interface AdvisorOption {
  email: string;
  hasSignedIn: boolean;
}

export interface TransferTarget {
  label: string;
  scenarioIds: string[];
  currentAdvisorEmail?: string;
}

const OTHER_ADVISOR_VALUE = "__other__";

export function TransferScenariosDialog({
  target,
  onOpenChange,
  onTransferred,
}: {
  target: TransferTarget | null;
  onOpenChange: (open: boolean) => void;
  onTransferred?: (targetAdvisorEmail: string) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const advisorsQ = useQuery({
    queryKey: ["/api/advisors"],
    queryFn: () => customFetch<AdvisorOption[]>("/api/advisors"),
    enabled: Boolean(target),
  });

  const [selectedEmail, setSelectedEmail] = useState<string>("");
  const [customEmail, setCustomEmail] = useState<string>("");

  useEffect(() => {
    if (!target) {
      setSelectedEmail("");
      setCustomEmail("");
      return;
    }
    const advisors = advisorsQ.data ?? [];
    const current = target.currentAdvisorEmail?.toLowerCase();
    const firstDifferent = advisors.find((a) => a.email !== current) ?? advisors[0];
    setSelectedEmail((prev) => prev || firstDifferent?.email || "");
  }, [target, advisorsQ.data]);

  const transferM = useMutation({
    mutationFn: (payload: { scenarioIds: string[]; targetAdvisorEmail: string }) =>
      customFetch<{ transferredCount: number; targetAdvisorEmail: string }>(
        "/api/scenarios/transfer",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      ),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: getListScenariosQueryKey() });
      toast({
        title: "Client transferred",
        description: `Moved ${res.transferredCount} ${
          res.transferredCount === 1 ? "scenario" : "scenarios"
        } to ${res.targetAdvisorEmail}.`,
      });
      onTransferred?.(res.targetAdvisorEmail);
      onOpenChange(false);
    },
    onError: (err: unknown) => {
      const message =
        err instanceof Error ? err.message : "Could not transfer client.";
      toast({
        title: "Transfer failed",
        description: message,
        variant: "destructive",
      });
    },
  });

  const resolvedEmail =
    selectedEmail === OTHER_ADVISOR_VALUE
      ? customEmail.trim().toLowerCase()
      : selectedEmail.trim().toLowerCase();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!target || !resolvedEmail) return;
    transferM.mutate({
      scenarioIds: target.scenarioIds,
      targetAdvisorEmail: resolvedEmail,
    });
  };

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!transferM.isPending) onOpenChange(open);
      }}
    >
      <DialogContent data-testid="dialog-transfer-client">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Transfer client to advisor</DialogTitle>
            <DialogDescription>
              Reassign{" "}
              <span className="font-medium text-foreground">{target?.label}</span>{" "}
              ({target?.scenarioIds.length ?? 0}{" "}
              {target?.scenarioIds.length === 1 ? "scenario" : "scenarios"}) to
              another advisor&apos;s Google account.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="transfer-advisor-select">New advisor</Label>
            <Select
              value={selectedEmail}
              onValueChange={setSelectedEmail}
              disabled={transferM.isPending}
            >
              <SelectTrigger
                id="transfer-advisor-select"
                data-testid="select-transfer-advisor"
              >
                <SelectValue placeholder="Choose an advisor…" />
              </SelectTrigger>
              <SelectContent>
                {(advisorsQ.data ?? []).map((advisor) => (
                  <SelectItem key={advisor.email} value={advisor.email}>
                    {advisor.email}
                    {target?.currentAdvisorEmail?.toLowerCase() === advisor.email
                      ? " (current)"
                      : ""}
                  </SelectItem>
                ))}
                <SelectItem value={OTHER_ADVISOR_VALUE}>
                  Other advisor email…
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {selectedEmail === OTHER_ADVISOR_VALUE && (
            <div className="space-y-2">
              <Label htmlFor="transfer-custom-email">Advisor Google email</Label>
              <Input
                id="transfer-custom-email"
                type="email"
                placeholder="advisor@moderncents.ca"
                value={customEmail}
                onChange={(e) => setCustomEmail(e.target.value)}
                required
                disabled={transferM.isPending}
                data-testid="input-transfer-custom-email"
              />
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={transferM.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={transferM.isPending || !resolvedEmail}
              data-testid="button-confirm-transfer"
            >
              {transferM.isPending ? "Transferring…" : "Transfer"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
