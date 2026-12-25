# Dashboard walkthrough ki taiyaari

Goal: bina notes ke samjha pao ki screen par data kahan se aata hai, aur har bada decision kyun liya. Backend ke liye pehle [backend walkthrough](../../docs/WALKTHROUGH.md) padho.

## Ek minute ka jawab

> "Backend is the main project. The dashboard makes it visible. Demo mode is a simulator that runs in the browser and follows the same dispatch rules, because the API correctly hides fleet data from customers. Live mode follows one real order over server-sent events with the customer's own token. The two are never mixed, and simulated data is always labelled."

## Kaunsa data asli hai?

Header ke theek neeche ek patti hamesha dikhti hai, scroll karne par bhi. **Amber "Simulated data"** matlab sab kuch browser mein bana hai. **Green "Real backend data"** matlab order API se aa raha hai. Connect karne se pehle patti grey hoti hai aur us par "Real backend, no order loaded yet" likha hota hai. Interview mein demo dikhate waqt sabse pehle yahi bolo.

## Dry run 1: offer timeout (demo)

**Offer timeout** button dabao aur right side ka Timeline dekho.

1. `DemoView.tsx` store ka `trigger('timeout')` call karta hai. `engine.ts` ek order banata hai jiska pehla rider jaan-boojh kar jawab nahi dega.
2. Food ready hote hi `dispatch()` sabse paas wale free rider ko offer deta hai. Offer pending hai, phir bhi rider ka ek slot hold ho jata hai.
3. 30 simulated seconds baad offer `EXPIRED` hota hai aur slot wapas free.
4. `chooseRider()` un riders ko peeche rakhta hai jinhe ye order pehle mil chuka hai. Isliye offer doosre rider ko jata hai.

**Sawal:** pending offer slot kyun hold karta hai? Maan lo rider ke paas ek hi slot bacha hai aur do offers chale gaye. `accept()` sirf pehla assign karega, doosre par backend 409 dega. Capacity nahi tootegi, par doosra order us rider par 30 seconds tak atka rahega jo use le hi nahi sakta. Slot hold hone se dispatcher pehle hi koi aur rider chun leta hai. `accept()` ka capacity check aakhri suraksha hai.

## Dry run 2: live order

1. Token paste kiya. `token.ts` role aur expiry browser mein hi check karta hai. Ye sirf jaldi error dikhane ke liye hai. Asli signature check backend karta hai.
2. `stream.ts` `fetch` se `/track` kholta hai, `Authorization` header ke saath.
3. Data tukdon mein aata hai. Ek event do chunks mein toot sakta hai. `sse.ts` tukde jodta hai aur poora event milne par hi aage bhejta hai.
4. `api.ts` har field check karta hai. TypeScript types runtime par nahi hote, isliye ye zaroori hai.
5. `session.ts` purane aur naye snapshot ko compare karke event banata hai, jaise "Order picked up".

**Khud try karo:** `dashboard/` folder mein `npm run live-order` chalao aur connect karo. Phir backend wali terminal mein Ctrl+C dabao. Header mein "Reconnecting" aayega. Repository root mein `npm start` se backend dubara chalao, thodi der mein "Live" wapas aa jayega. Agar backend band rehte waqt script ne request bheji, toh live-order wali terminal mein error dikhega aur order wahin ruk jayega. Ye normal hai. Tab script dubara chalao aur naya order connect karo.

## Dry run 3: ek request Vercel se backend tak

Ye flow 25 December 2026 ko asli page, [trayce-dispatch.vercel.app](https://trayce-dispatch.vercel.app), par ek test order se check kiya gaya hai.

1. Browser `/backend/api/orders/<id>/track` maangta hai. Ye dashboard ka apna domain hai, isliye CORS ka sawal hi nahi uthta.
2. `vercel.json` ke `rewrites` mein sirf teen paths hain: health, track aur support. Path match hua toh Vercel request ko Railway par bhejta hai.
3. Koi `/backend/api/eval/actors` maange toh list mein match nahi milta, aur Vercel 404 deta hai. Request backend tak pahunchti hi nahi.
4. Jawab par `private, no-store` laga hai, taaki ek customer ka order cache hokar kisi aur ko na dikhe.

**Sawal:** `/backend/*` jaisa wildcard kyun nahi lagaya? Kyunki actor creation bina login ke chalta hai. Wildcard use bhi public page se khol deta.

## Decisions aur unke reasons

| Decision | Kyun | Kya khoya |
| --- | --- | --- |
| Fleet view simulated hai | API customer ko sirf uska order dikhata hai. Admin token public page par dena galat hota | Real fleet live nahi dikhti |
| `fetch`, `EventSource` nahi | `EventSource` Authorization header nahi bhej sakta. Token URL mein daalne se logs mein chala jata | Parsing aur reconnect khud likhna pada |
| Same-origin proxy, sirf teen paths | Backend CORS headers nahi bhejta, aur use badalna nahi tha | Beech mein ek aur hop. Vercel lambi stream 120 seconds par kaat sakta hai |
| Seeded random aur virtual clock | Same seed, same result. Tests bina wait kiye chalte hain | Simulator likhne mein zyada mehnat |
| `useSyncExternalStore`, Redux nahi | Sirf do stores hain. React ka built-in tool kaafi hai | Redux DevTools nahi milte |
| Map React ke bahar | Riders har frame move karte hain. React se har frame render karna mehenga hai | Map code imperative hai |
| Exponential backoff aur jitter | Backend restart ho toh saare clients ek saath wapas na aayein | Kabhi kuch seconds zyada wait |

## Pucha ja sakta hai

- **"Is this real data?"** Demo: no, and the screen says so. Live order: yes, from the API.
- **"How do you know the simulator matches the backend?"** Parity tests run my distance, delay and support code against the real backend modules. The dispatcher is a reimplementation with its own tests, and the README lists what it leaves out.
- **"What if the connection drops silently?"** The backend sends a keepalive after 15 idle seconds. After 40 silent seconds the client drops the connection and reconnects. I found that Vite's proxy hides a dead backend by testing with a killed process.
- **"Why not add CORS to the backend?"** It works too, but it changes a backend that is being judged. The proxy needs no backend change, and it exposes three paths instead of the whole API.
- **"Where is the token stored?"** Only in memory. Reload loses it. That is less convenient, but nothing is left behind for another script or user to find.
- **"Does the ETA use traffic?"** No. It uses straight-line distance with a road multiplier, the same formula as the backend.
- **"What would you build next?"** A read-only operator role and fleet endpoints. The [integration report](INTEGRATION.md) lists them.

## Practice

1. `engine.ts` mein `accept()` ki har condition ka reason bolo.
2. `order.ts` mein `OFFER_LIFETIME_MS` ko 10 seconds karke `npm test` chalao. Sirf ek test fail hoga, parity wala. Baaki kyun pass hue? Phir change wapas lo.
3. Batao ki reconnect ke beech agar order `READY` se `DELIVERED` ho jaye, toh timeline mein kya dikhega. Hint: `observedChanges()` dekho.
