<div align="center">

# @idaria/plugin-channel-slack

### Sprich mit deinen idaria-Agenten aus Slack.

Ein signiertes idaria-Plugin, das Slack mit deinem Agenten-Team verbindet. Es leitet DMs und @-Erwähnungen an deine Agenten und postet die Antwort in derselben Unterhaltung zurück.

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)
[![Built for idaria](https://img.shields.io/badge/built%20for-idaria-2496ED.svg)](https://github.com/byte5ai/idaria)
[![TypeScript](https://img.shields.io/badge/built%20with-TypeScript-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[**Haupt-Repo**](https://github.com/byte5ai/idaria) · [**Website**](https://idaria.ai) · [**Plugin-Hub**](https://hub.idaria.ai) · [**Was es kann**](#was-es-kann) · [**Installation**](#installation)

🇬🇧 This guide is also available [in English](./README.md).

</div>

---

idaria ist ein selbst-hostbares agentisches OS: stelle Multi-Agent-Teams aus signierten Plugins zusammen, betreibe sie auf der eigenen Maschine und erhalte für jede Aktion eine nachvollziehbare Spur. Dieses Plugin lässt Menschen diese Agenten direkt aus Slack erreichen. Haupt-Repo: [byte5ai/idaria](https://github.com/byte5ai/idaria).

## Was es kann

Verbindet Slack mit idaria. DMs und @-Erwähnungen werden an deine Agenten geleitet, und die Antwort kommt in derselben Unterhaltung zurück.

Es gibt zwei Transports:

- **Events API** über einen öffentlichen HTTPS-Webhook. Empfohlen für die Produktion.
- **Socket Mode** als Fallback, wenn du keinen öffentlichen Host hast.

## So funktioniert es in idaria

Ein Channel-Plugin (`kind: channel`). Der idaria-Kernel aktiviert es aus der `manifest.yaml`, dann empfängt es Slack-Events über den Webhook oder den Socket, leitet jede Nachricht an die Agent-Runtime weiter und postet die Antwort nach Slack zurück. Du brauchst zuerst einen der Agent-Runtime zugewiesenes Modell, sonst gibt es nichts, womit geantwortet werden kann.

## Installation

1. Installiere über den [Plugin-Hub](https://hub.idaria.ai) in der idaria-Admin-UI (Store, Upload), oder lade das gebaute ZIP direkt hoch.
2. Trage die Setup-Felder unten ein. Für dieses Plugin gibt es keinen API-Key.
3. Weise der Agent-Runtime zuerst ein Modell zu, damit der Chat-Agent ein Modell hat, auf dem er läuft.

## Agenten in Slack

**Ansprechen.** Dieses Plugin betreibt **eine Slack-App pro Installation**: ein Bot-Token, ein Bot-Name, ein Avatar. Der Sprecher zeigt sich deshalb nicht über die Plattform, und mehrere Agenten im selben Slack erreichst du mit dem nativen Befehl **`/agent`**:

- `/agent Mira` wählt Mira für dich in dieser Unterhaltung, `/agent` hebt deine Auswahl auf, `/agents` listet die Agenten, die dir hier zur Verfügung stehen.
- Das Plugin leitet nur den Text weiter (der Resolver des Kernels übergibt den Turn an einen Chat-Agenten, der `/agent`, `/agent Mira` und `/agents` selbst ausführt). Der idaria-Kernel speichert die Auswahl pro Person und Unterhaltung, prüft die Verfügbarkeit und antwortet mit einer kurzen System-Meldung, die nur du siehst (ephemere Nachricht).
- Slack erlaubt keine Slash-Commands in Threads. Schreibe dort `@DeinBot /agent Mira`, das wird genauso behandelt.
- Lege den Befehl in deiner Slack-App an (**Slash Commands**): `/agent`, Request URL `<public_base_url>/api/slack/commands` (Events API) oder keine URL (Socket Mode). Siehe die Setup-Anleitung.

**Eigene App pro Agent.** Slack erlaubt eine App pro Agent mit eigenem Namen, Avatar und eigener `@Erwähnung` (`chat:write.customize` ändert nur Name und Avatar je Nachricht und ist keine ansprechbare Identität, deshalb wird es nicht benutzt). Neben der App aus seinem Setup betreibt dieses Plugin eine App pro Agent (Spec 2042 §5.3). Für jeden Agenten: eine Slack-App aus demselben App-Manifest anlegen, benannt wie der Agent, im Workspace installieren und ihre Zugangsdaten in idaria unter **Operator → Agenten → der Agent → Kanäle → Eigene Bots → Slack** eintragen: den Bot User OAuth Token und, passend zum Transport dieses Kanals, das Signing Secret (Events API; Request-URL der App `<public_base_url>/api/slack/agent-bots/<Member-ID, klein>/events`, die Member-ID steht nach dem Verbinden auf der Agent-Seite) oder einen App-Level-Token (Socket Mode). idaria gibt die Zugangsdaten einmal an dieses Plugin; das Plugin prüft den Bot-Token mit `auth.test`, legt sie in seinem eigenen Vault ab (`agent_app_<Member-ID>`), startet die App und meldet den Routing-Schlüssel `slack-bot:<Member-ID>`. Danach spricht jeder, der diese App erwähnt oder ihr schreibt, mit genau diesem Agenten (`/agent` sagt dort, wessen App es ist), die Antworten des Agenten und idarias Beiträge in seinem Namen gehen ohne Namenszeile über seine App, und eine App, die idaria keinem Agenten zuordnet, antwortet nur mit einem kurzen Systemhinweis. Die App eines Agenten antwortet, wenn sie erwähnt oder per DM angeschrieben wird, auch bei *In Channels antworten = alle* (sonst würde jede Agenten-App im Channel auf dieselbe Nachricht antworten). Ist Slack beim Start von idaria nicht erreichbar, starten die Agenten-Apps im Hintergrund, sobald es wieder geht. Entfernen auf der Agent-Seite hält sie an und löscht ihre Zugangsdaten. Agenten ohne eigene App erreichst du über die gemeinsame App mit `/agent`.

**So sehen Antworten aus.** Wie die Nachricht eines Kollegen: keine Statuszeile, kein Chip, keine Fußzeile, keine Buttons, keine Folgefragen-Liste.

- Ein Agent in der Unterhaltung: keine Namenszeile. Mehrere Agenten: eine schlichte Zeile `Name:`, wo der Sprecher sonst unklar wäre. Die Sprecher-Historie liegt im Speicher; nach einem Neustart wird eine Unterhaltung ab dem zweiten Sprecher wieder als Mehr-Agenten-Unterhaltung erkannt.
- Der gelieferte Beitrag eines befragten Kollegen wird nicht unter der Antwort wiederholt; nur wenn die Rückfrage scheitert, erscheint die Fehlerzeile (ADR 0379).
- Meldungen des Systems (zum Beispiel „dieser Agent ist für dich nicht verfügbar") sind eigener Klartext, nie unter dem Namen eines Agenten.
- Auswahlfragen werden zu einer nummerierten Liste im Text.
- Die KI-Kennzeichnung ist Teil des Antworttextes und folgt der Häufigkeits-Einstellung des Betreibers.
- Es gibt **keine Empfangsbestätigung per Reaktion** mehr (das frühere Augen-Emoji) und keinen Tipp-Indikator: Slack bietet einem Bot außerhalb der KI-Assistenten-Oberfläche keinen. Bei langer Arbeit bestätigt der Agent nach 8 Sekunden einmal („ich kümmere mich darum", unter seinem Namen, wie ihn der Kernel vorab nennt) und antwortet dann. Ein Slash-Command, der seine 30-Minuten-`response_url` überlebt, wird als ephemere Folgenachricht beantwortet.

**Wer fragt.** Der Kernel erfährt den Absender als Principal in der einen Form, die alle Kanäle nutzen (`channelUserPrincipal` des SDK): `user:<E-Mail>`, wenn Slack die E-Mail des Mitglieds liefert (`users.info`, Bot-Scope `users:read.email`; Slack bestätigt Workspace-Adressen), sonst `user:slack-user:<Member-ID, klein>`. Auswahl und Verfügbarkeit hängen daran, und die Personensuche der Conductor-Schritte schreibt dieselbe Form, damit eine Freigabe den Turn der Person trifft. Derselbe `users.info`-Aufruf liefert die Sprache: `de` oder `en` gehen an den Kernel, damit seine Meldungen und die Bestätigung „ich kümmere mich darum" sie sprechen (andere Sprachen: Deutsch). Ohne `users:read.email` gilt die ID-Form; ein fehlgeschlagener Abruf blockiert nie eine Nachricht.

**Wo deine Auswahl liegt.** `/agent` wird für dich und den **Channel** (bzw. die DM) gespeichert, in dem du den Befehl tippst, nie für den ganzen Workspace. Eine Workspace-Bindung beantwortet weiter normale Nachrichten in jedem Channel; `/agent` geht an den Eintrag des Channels, damit deine Wahl in diesem Channel bleibt. Slack kennt keine Auswahl pro Thread: sie gilt pro Channel.

**Absagen.** Antwortet kein Agent auf einen Turn (deaktiviert, gelöscht, für dich nicht verfügbar, niemand angesprochen), bekommst du die `system`-Meldung des Kernels, nie die Antwort eines anderen Agenten. `/agent` funktioniert dann trotzdem, du kannst also einen Agenten wählen. Eine Antwort ohne Sprecher wird zurückgehalten und durch eine kurze System-Meldung ersetzt (fail-closed).

**Proaktive Nachrichten.** Das Plugin meldet dem Kernel einen Direktnachrichten- und einen Konversations-Sende-Provider an (Erinnerungen, Freigaben, Berichte). Sie posten über die App, die idaria nennt (`asChannelKey`): die eigene App des Agenten, wenn er eine hat, sonst die gemeinsame, und können Slack-Mitglieder @erwähnen. Eine Umfrage oder Fragekarte wird abgelehnt, der Kernel postet sie dann selbst als nummerierte Klartext-Frage und merkt sie sich als offen (der Provider meldet dafür die Slack-`ts` der Nachricht). Du antwortest mit der Nummer, als Antwort im Thread der Frage oder, wenn es die einzige offene Frage ist und du den Bot ansprichst, als Nachricht im Channel bzw. in der DM.

**Reaktionen.** Moderiert ein Agent eine Unterhaltung, nimmt idaria einen Beitrag still auf: es setzt ein Daumen-hoch (`+1`) auf die Nachricht der Person, statt sie zu wiederholen (Spec 2043 §5.14). Der Conversation-Provider deklariert `reactions` und ruft [`reactions.add`](https://docs.slack.dev/reference/methods/reactions.add) mit der Slack-Channel-ID und dem `ts` der Nachricht auf, wie das eingehende Event sie gemeldet hat, und zwar als genau die App, die idaria nennt (`asChannelKey`): die eigene App des Agenten oder die gemeinsame App, nie eine andere. Ergänze den Bot-Scope `reactions:write` (optional): ohne ihn antwortet `react` mit `not_permitted`, und der Aufrufer entscheidet, was stattdessen passiert (der Facilitator kann seine Bestätigung posten). Hat die App schon reagiert, gilt das als erledigt. Das ist keine Empfangsreaktion: von sich aus reagiert der Bot weiterhin auf nichts.

**Trigger und Routinen.** Ein Agent kann in einer Unterhaltung einen Trigger oder eine Routine setzen („erinnere mich morgen um 9“, ein Wochenbericht). Jeder Turn öffnet den Routinen-Kontext von idaria (`routinesIntegration@1`, nur mit Datenbank), erst damit bekommt der Agent diese Werkzeuge hier, und die Zustellung geht später über die App, über die die Unterhaltung läuft, im selben Thread: die eigene App des Agenten ohne Namenszeile, die gemeinsame App benannt wie eine Antwort. Eine App, die entfernt oder einem anderen Agenten gegeben wurde, stellt nichts zu.

**Nachrichten-Protokoll für den Kernel.** Damit das geht, meldet das Plugin dem Kernel jede menschliche Nachricht in Channel, Thread oder DM (`created`-Ereignisse über `emitConversationMessage`, per Feature-Detection; der Kernel behält sie nur für eine Unterhaltung, die er moderiert, und verwirft den Rest): Unterhaltung = Slack-Channel-ID, `messageId` = `ts`, eine Thread-Antwort trägt die Thread-Wurzel als `replyToMessageId`, eine Erwähnung des Bots setzt `addressedToBot`. Slash-Commands, abgeschaltete DMs und Channels außerhalb der Allowlist werden nicht gemeldet. Das startet für sich keinen Turn; darüber entscheidet weiter die Mention-Regel. Eine Nachricht, die einen Turn starten würde, wird vorher gemeldet (`reportConversationMessage`, wartet höchstens 1,5 s): nimmt der Kernel sie als getippte Antwort auf eine offene Frage, startet kein Turn, der Agent beantwortet also nicht zusätzlich „2". Bei Timeout oder Fehler und auf einem älteren Kernel läuft der Turn wie bisher. Der Kernel kennt jede App dieser Installation (die gemeinsame und die App jedes Agenten) unter dem Schlüssel **`slack-bot:<Bot-Member-ID, klein>`** (z. B. `slack-bot:u0abc123`): Er ist die empfangende Identität dieser Ereignisse, der Routing-Schlüssel der App eines Agenten und das `asChannelKey`, unter dem ihre Beiträge rausgehen.

**Gruppen.** Der Bot liest, wer in einem Channel oder Gruppenchat ist (`conversations.members`), und gibt dem Kernel eine ehrliche Teilnehmerliste (vollständig, teilweise oder unbekannt). Die Zielgruppen-Prüfung des Kernels braucht sie: ohne Liste antwortet ein Agent in einer Gruppe nicht. Ergänze die Bot-Scopes `channels:read`, `groups:read`, `im:read` und `mpim:read`. Ein fehlender Scope erscheint im Log als „Liste unbekannt", nicht als Raten. Eine gelesene Liste gilt 30 Sekunden; eine frische Abfrage (`fresh: true`) fragt immer Slack, und wenn jemand dazukommt oder geht, wird die gespeicherte Liste sofort verworfen. Scheitert das Lesen auf irgendeiner Seite, ist die Liste `unknown`, nie `complete`.

## Moderation in Slack

Ein moderierender Agent (Spec 2043) moderiert einen Slack-Channel oder Gruppenchat über seine eigene Slack-App (siehe *Eigene App pro Agent*). Er postet und schreibt Direktnachrichten also unter eigenem Namen und Avatar.

- **Jede Nachricht, pro Unterhaltung.** Solange die Moderation ein Nachrichten-Abo für eine Unterhaltung hält, gibt das Plugin dem Kernel jede menschliche Nachricht dort: neue Nachrichten (auch Thread-Antworten, die zusätzlich in den Channel gehen, und Nachrichten mit Datei), Bearbeitungen (`message_changed`), Löschungen (`message_deleted`) und Reaktionen (`reaction_added` / `reaction_removed`). Was davon in welcher Phase zählt, entscheidet der Kernel. Anderswo gelten die Erwähnungsregeln: Eine einfache Nachricht wird dort nicht erfasst und startet keinen Turn. Bearbeitungen, Löschungen und Reaktionen starten nie einen Turn.
- **Mitglieder.** `member_joined_channel` und `member_left_channel` gehen als `members_added` / `members_removed` an den Kernel; wird die App selbst eingeladen, ist das `bot_added`, mit der einladenden Person. Mitglieder tragen ihren Slack-Anzeigenamen. Andere Apps und Bots, die kommen oder gehen, werden nicht gemeldet: Sie sind nie Teilnehmende. Eine Reaktion oder Bearbeitung einer anderen App wird ebenfalls nicht gemeldet. Wird eine Nachricht mit Thread-Antworten gelöscht, schickt Slack einen geänderten Platzhalter (`tombstone`); das Plugin meldet ihn als Löschung. Ereignisse einer Unterhaltung erreichen den Kernel in der Reihenfolge, in der Slack sie geschickt hat. `bot_present` wird höchstens alle 12 Stunden erneut gesendet, weil der Kernel es nach 24 Stunden vergisst. Die erste menschliche Nachricht in einer Gruppe meldet dem Kernel außerdem, dass die App dort ist (`bot_present`), für Channels, in die die App schon vor dem Start von idaria kam.
- **Bereitschaft.** Pro Unterhaltung meldet das Plugin dem Kernel, ob die App des Agenten Mitglied ist, jede Nachricht lesen und posten darf. Slack kennt keine Berechtigung pro Unterhaltung wie Teams: Eine App, die Mitglied ist und den `*:history`-Scope der Unterhaltungsart hat, bekommt jede Nachricht. Die Scopes prüft das Plugin am Bot-Token. Für die Event-Abos einer App hat Slack keine API, deshalb müssen `message.channels`, `message.groups`, `message.mpim`, `message.im` und die beiden `member_*`-Events in der App gesetzt sein (Setup Schritt 4). Fehlen sie, sieht die Bereitschaftsprüfung das nicht. Die Scopes werden nach 5 Minuten neu gelesen. Die eigenen Einstellungen des Kanals zählen mit: Sind DMs abgeschaltet, ist eine DM `unsupported_conversation`; steht die Unterhaltung nicht in einer gesetzten Allowlist, kann die App nicht jede Nachricht lesen (`consent_missing`). Die Prüfung fragt Slack einmal, ohne Wiederholung und mit 5 Sekunden Timeout; ein Fehler ist `graph_error`. Weil sich die Event-Abos nicht prüfen lassen, sagt jeder Bericht `verified: false`.
- **Fähigkeiten.** Das Plugin meldet dem Kernel, was eine Unterhaltung liefert (`registerMeetingSourceProvider`, Spec 2043 §6.1): Text und Bearbeitungen, Reaktionen nur mit `reactions:read`; hinaus: Text, Erwähnungen und Direktnachrichten (in einer DM: Text). Nur Chat, keine Live-Sitzung.
- **Antworten auf eine DM.** Antwortet jemand im Thread auf eine DM der App (etwa eine Erinnerung), nennt der Turn die Nachricht, auf die er antwortet (`TurnOrigin.replyToMessageId`, der `ts`, den das Plugin für den eigenen Beitrag gemeldet hat; ab channel-sdk 0.3.11).
- **Abstimmen per Text.** Alles geht als Chat-Nachricht: Stimmzettel, Beiträge, Status und Stopp. Slack hat für Apps keine Umfrage-API. Eine Umfrage oder Fragekarte wird deshalb als nummerierter Text-Stimmzettel gepostet, die Antworten sind getippte Nachrichten. Block-Kit-Buttons nutzt das Plugin nicht: Sie bräuchten einen Interaktions-Endpunkt, den es nicht betreibt. Eine Stimme ohne Erwähnung des Bots wird in einer moderierten Unterhaltung erfasst.

**Was Slack hier nicht kann.** Keine nativen Umfragen (stattdessen Text-Stimmzettel). Keine Eingaben aus einer Live-Sitzung: Huddles geben Bots weder Audio noch Transkript noch Beitritts- und Austritts-Events, eine Slack-Unterhaltung ist also eine reine Chat-Sitzung. Bearbeitungen tragen in Slack keine Revisionsnummer: Das Plugin zählt sie im Speicher ab 1, die verbindliche Revision vergibt der Kernel. Die Sende-Provider melden keine Umfragen und Karten; im Chat zu sagen, was hier nicht geht, ist Sache des Moderators (Kernel).

## Konfiguration

| Feld | Hinweis |
| --- | --- |
| Bot User OAuth Token (`xoxb-...`) | Pflicht. |
| Public HTTPS Base-URL | Für den Events-API-Transport. |
| Signing Secret | Für den Events-API-Transport. |
| App-Level Token (`xapp-...`) | Nur für Socket Mode. |
| Channel-Verhalten | Wie der Bot in Channels reagiert. |
| DMs erlauben | Lässt den Bot Direktnachrichten beantworten. |
| Allowlist | Optional. |

Nutze für die Produktion den Events-API-Transport. Socket Mode funktioniert ohne öffentlichen Host.

### Öffentliche Pfade für die Events API

Slack schickt seine Anfragen ohne idaria-Sitzung. Das Plugin deklariert die drei Pfade, auf denen es empfängt, in `permissions.public_paths`, und idaria bedient sie erst, wenn du sie auf der Plugin-Seite freigibst:

| Pfad | Was Slack dorthin schickt |
| --- | --- |
| `/api/slack/events` | Events und die einmalige Prüfung der Request URL |
| `/api/slack/commands` | Den Slash-Befehl `/agent` |
| `/api/slack/agent-bots` | Events und Befehle der eigenen Apps von Agenten |

Bis zur Freigabe antwortet idaria Slack mit 401, und die Prüfung der Request URL in Slack schlägt fehl. Das gilt auch nach einem Update von 0.8.x: Gib die Pfade nach der Installation von 0.9.0 einmal frei. Jede Anfrage prüft das Plugin weiterhin selbst: Slacks `X-Slack-Signature` über den Rohinhalt mit dem Signing Secret der App, höchstens 5 Minuten alt, bevor irgendetwas gelesen wird. Ohne Signing Secret wird jede Anfrage abgelehnt.

Wenn du keine öffentlichen Pfade öffnen willst, nimm stattdessen Socket Mode: Public HTTPS Base-URL leer lassen und einen App-Level-Token eintragen. Socket Mode braucht keine Freigabe.

## Aus dem Quellcode bauen

```bash
npm ci
npm run build   # tsc, schreibt dist/
npm test        # node:test über esbuild
```

`npm ci` ist das ganze Setup: `@idaria/plugin-api` und `@idaria/channel-sdk` kommen von npm, exakt gepinnt in `devDependencies`; ein idaria-Checkout ist nicht nötig. Die Version von `@idaria/plugin-api` ist zugleich die Untergrenze von `compat.core` in `manifest.yaml`; das Packen bricht bei Abweichung ab, beide also zusammen anheben. Zur Laufzeit stellt der idaria-Host die Pakete bereit.

## Lizenz

[MIT](LICENSE), byte5 GmbH