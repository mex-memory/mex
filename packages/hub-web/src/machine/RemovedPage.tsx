import type { MachineUninstallResult } from "@mex/hub-contracts/machine";
import { CircleCheck } from "lucide-react";
import { Card, CardContent, CardHeader } from "../components/primitives/card";
import { storageSize } from "./format-size";
import { CommandCard, OPEN_MEX_COMMAND } from "./ui";
import styles from "./machine.module.css";

/** The last page after uninstalling from the browser. */
export function RemovedPage({ outcome }: { outcome: MachineUninstallResult }) {
  return (
    <Card className={styles.commandCard}>
      <CardHeader className={styles.commandHeader}>
        <span className={styles.commandGlyph}><CircleCheck aria-hidden="true" /></span>
        <h1 className={styles.pageTitle}>MEX is removed</h1>
        <p>Your agents’ settings are back the way they were before MEX.</p>
        {outcome.purged
          ? <p>All MEX data was deleted. Team files committed to your repos stay; they belong to the team.</p>
          : <p>Your data is still in <code>{outcome.dataPath}</code> ({storageSize(outcome.dataSize)}). Type <code>{OPEN_MEX_COMMAND}</code> in a terminal to reconnect your agents and open your saved data. Run setup again to restore repo files.</p>}
      </CardHeader>
      <CardContent className={styles.removedNext}>
        <h2>To remove the program too</h2>
        <CommandCard command={outcome.programCommand} compact />
      </CardContent>
    </Card>
  );
}
