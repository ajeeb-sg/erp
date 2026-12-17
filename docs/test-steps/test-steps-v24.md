# ServeGas ERP v24 (TEST 24) – what changed and how to check it

## 1. Client Enquiry → Enquiries
- Allocate a mail whose category is **Client Enquiry / RFQ** → it appears in **Enquiries** with the same employee.
- Also works when the category is changed to Client Enquiry after allocation, and when the mail is reassigned.
- Mails allocated earlier without an enquiry are added automatically the first time Fathima, the GM or GN Master signs in.

## 2. Allocate in one place
- **Unprocessed Emails**: each unallocated row has an **Allocate** button in "Assigned to".
- Opening a mail shows **Allocate this email** at the top (category, employee, department, Allocate).
- The old Allocation page is now **Workload** (figures only, plus a link to Unprocessed Emails).

## 3. Reports
- Overview page: **Business reports** in colour (sales value tiles, emails & enquiries per month, emails by category, enquiries/quotations by employee, quotation results, pipeline). Panels that repeated the dashboard were removed.
- Day-wise Report: **Key report** tiles at the top with ▲▼ against the previous day/week/month; Excel and PDF as before.
- Department table: "Unprocessed" now counts mails still unprocessed at the end of the period; mails without a department get their own row.
- Pending activities: **Received / created** date and **Days pending** columns.

## 4. Fathima's home and My Tasks
- Fathima's home no longer shows the long "Assigned by me – live status" table (other roles keep it).
- Fathima's **My Tasks** opens with small cards (New, Accepted & ongoing, Waiting, Submitted for review, Overdue, Rejected, Completed, Assigned by me, To review, Management tasks, All). Click a card to list those tasks.

## 5. Period filter
- Overview page: Month now shows a month and a year dropdown (works in every browser).

## 6. Go-live (1 January 2027): Clear trial data
Only GN Master sees this. Do it once, just before going live.
1. Sign in as **gn** → Settings & Masters → **System**.
2. Card **Go-live: clear trial data** → check the go-live date (default 1 Jan 2027).
3. Click **Clear trial data…** → confirm → type **CLEAR** → OK.
4. The server takes a backup first, removes all trial emails, tasks, enquiries, quotations, meetings, activities, notifications and daily reviews, and restarts numbering at 0001. Staff, logins, departments, folders, settings and the mailbox connection stay.
5. From then on only emails received on or after the go-live date are synced.
