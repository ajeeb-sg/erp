# ServeGas ERP TEST(20) – what to test

File: `ServeGas_ERP_TEST(20).html` (open in Chrome; each user in a separate tab of the same browser).

## 1. New graphical dashboard (every home page)
1. Log in as **salah** (General Manager). At the top you now see: greeting with one-line summary, period buttons (Today / 7 days / This month), Department and Staff filters, 4 big number cards, a row for Enquiries / Quotations / Meetings / Operational activities, "Who is carrying the load" bars, "Tasks by status" ring, "Email pipeline", "Work coming in vs work finished" and "Needs attention".
2. Colours are the same everywhere: green = done, blue = in progress, light blue = new, orange = overdue / action needed.
3. Click any card, bar, pipeline line or attention item: it opens that list or task.
4. Log in as **asif**, **jithu**, **leogin**: staff see only their own work. Managers (saffdar, ajeeb, asif's team view) see their team. gn, salah and fathima see everyone.
5. The old tables are still below the new section, unchanged.

## 2. Reply, CC and info mails – the "Updates" tab
1. Log in as **fathima** → Unprocessed Emails. A new tile **"Updates – replies, CC, info to sort"** appears. Unprocessed now shows only new enquiries.
2. Click the Updates tile. Left: mails with the ERP's guess (chip with "?") and the task it belongs to. Right: the selected mail, "ERP suggests …" with the reason, four type buttons and the task.
3. Pick a type and press **Confirm**:
   - **New enquiry** → goes back to Unprocessed for normal allocation.
   - **Progress update** → joins the task, the person on the task is notified.
   - **Action needed** → joins the task as a red to-do, the person is notified, it shows in "Needs attention" on the dashboards.
   - **Info only** → kept on the task with no alert; with no task it goes to the folder "Info only".
4. The same "Mail type" box is at the bottom of every email you open.

## 3. Task timeline
1. Open a task that came from an email (e.g. as asif). The **Timeline** shows the first email, every reply / CC / info mail with its colour, work steps, and open actions.
2. Press **Mark action done** on a red action, add a short note. The allocator is told.

Nothing changed on the server rules for email sync; the ERP only suggests a type, a person confirms it.
