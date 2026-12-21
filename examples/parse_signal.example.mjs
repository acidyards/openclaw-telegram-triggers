// Example --transform module for inbox_consumer.mjs.
// Turns a signal post like
//   "#late_goal  Team A - Team B  62'  1:0
//    Over 1.5 -> 1.85
//    https://bookmaker.example/live/123/456"
// into structured task fields. Return null to ignore a message, throw to reject it.

export function transform(envelope) {
  const text = envelope.message.text;
  if (!text.includes("#late_goal")) return null; // not a signal: archive as ignored

  const url = text.match(/https?:\/\/\S+/)?.[0];
  const minute = Number(text.match(/(\d{1,3})'/)?.[1]);
  const score = text.match(/(\d+):(\d+)/);
  const market = text.match(/Over (\d+(?:\.\d+)?) -> (\d+(?:\.\d+)?)/);
  if (!url || !Number.isFinite(minute) || !score) throw new Error("signal format changed: url, minute or score missing");

  return {
    signal: {
      url,
      minute,
      score: [Number(score[1]), Number(score[2])],
      market: market ? { line: Number(market[1]), odds: Number(market[2]) } : null,
    },
  };
}
