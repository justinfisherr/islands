import { useEffect, useState } from "react";
import { currentSubscription, disablePush, enablePush, isIOS, isStandalone, permission, syncPush } from "../lib/push.js";

// A word every two hours, pushed to the home screen app. iOS only allows this
// inside a Home Screen app, so that case gets the install hint instead.
export default function PushCta() {
  const [state, setState] = useState("checking");
  const [note, setNote] = useState("");

  useEffect(() => {
    let alive = true;
    async function check() {
      if (isIOS() && !isStandalone()) {
        if (alive) setState("install");
        return;
      }
      if (permission() === "granted" && (await currentSubscription())) {
        if (alive) setState("on");
        return;
      }
      if (alive) setState(permission() === "unsupported" ? "unsupported" : "off");
    }
    check();
    syncPush({ lang: "en" });
    return () => {
      alive = false;
    };
  }, []);

  async function turnOn() {
    setState("busy");
    setNote("");
    const result = await enablePush({ lang: "en" });
    if (result.ok) {
      setState("on");
      return;
    }
    if (result.reason === "install" || result.reason === "unsupported") {
      setState("install");
      return;
    }
    setState("off");
    setNote(
      result.reason === "denied"
        ? "Notifications are blocked. Allow them in Settings, then try again."
        : "Could not turn the word push on.",
    );
  }

  async function turnOff() {
    setState("busy");
    await disablePush();
    setState("off");
    setNote("Word push off.");
  }

  return (
    <div className="pushcta">
      {state === "on" ? (
        <button type="button" className="on" onClick={turnOff}>
          <span className="pushdot" aria-hidden="true" />
          A word every two hours · on
        </button>
      ) : state === "install" || state === "unsupported" ? (
        <span className="pushhint">
          Add this page to your Home Screen, then turn the word push on from there.
        </span>
      ) : (
        <button type="button" onClick={turnOn} disabled={state === "busy"}>
          {state === "busy" ? "Turning on…" : "A word every two hours"}
        </button>
      )}
      <span className="note">
        {note ||
          (state === "on"
            ? "Between 8am and 10pm. Tap a notification to open the word."
            : "One word from your deck, weighted toward the shaky ones. Tap it to see the meaning.")}
      </span>
    </div>
  );
}
