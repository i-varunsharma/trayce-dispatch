# Trayce ko kaise samjhein

Aaj pehla goal hai apne laptop par ek order ko PLACED se DELIVERED tak dekhna. Agla goal hai bina AI ke samjhana ki ek hi order do riders ko kyun assign nahi hota.

## 1. Server, route aur database

- **Server** program hai jo port par requests sunta hai. local/server.js mein createServer aur listen dekh.
- **Route** method aur path ki jodi hai. worker/index.js mein POST /api/orders ko dhoondh. GET order ki current state padhta hai. POST koi action request karta hai.
- **Database** order ko program ke restart ke baad bhi sambhal kar rakhta hai. drizzle/0001_tables.sql mein actors, orders, offers aur indexes dekh.
- **Worker** local/queue.js mein independent thread hai jo due orders process karta hai. Folder ka naam worker hai, lekin har file alag thread mein nahi chalti.

Pehla exercise. Browser mein /health khol. Server ko Ctrl+C se band kar. Wahi URL refresh kar. Ab server dubara chala. Isse samajh aayega ki browser client hai aur API ek running process hai.

## 2. Auth aur roles

worker/auth.js mein issue signed JWT banata hai. authenticate signature aur expiry verify karta hai. allow role check karta hai. riderOnly check karta hai ki URL ka rider ID token ke subject se match kare.

Soch. Agar rider A ke paas valid token hai, kya woh B ki location update kar sakta hai? Token identity prove karta hai. Action ki permission alag check hoti hai. Missing ya invalid credentials par 401. Valid identity ke saath forbidden action par 403.

## 3. Order, retries aur payment

Pehle predict kar. Customer ne order place kiya. Server ne save kar liya, response se pehle Wi-Fi chala gaya. Customer Retry kare toh kya hona chahiye?

1. scripts/client.js mein create ek key aur order body bhejta hai.
2. worker/orders.js mein createOrder payload validate karta hai. Amount ko integer minor units mein convert karta hai.
3. Database mein UNIQUE(customer_id,idem) same customer aur key par do rows ko rokta hai.
4. Same request aaye toh existing order milta hai. Same key ke saath changed payload aaye toh fingerprint mismatch par 409.
5. Payment provider ka webhook signed bytes bhejta hai. Signature verification JSON parse karne se pehle hoti hai. Event ID dobara use karna allowed nahi hai.
6. Payment success se paid true hota hai. Restaurant ab ACCEPTED set kar sakta hai. Phir READY. Rider ka offer accept karna aur restaurant ka order ACCEPTED karna alag actions hain.

Question. Agar backend sirf SELECT karta aur existing row na milne par INSERT karta, toh do simultaneous requests ka kya risk hota?

## 4. Dispatch aur capacity

Restaurant READY karta hai. Usi database write mein due_ms set hota hai. Isliye queue mein job save karne ke liye doosri network call nahi chahiye. Agar process crash ho jaye, restarted worker due row dekh sakta hai.

Dry run. R1 aur R2 dono online hain. R1 paas hai toh usko pehla offer milta hai. R1 chup raha. 30 seconds ke baad accept kare toh time check fail, bhale worker ne expired mark abhi tak na kiya ho. Agli worker run par R2 ko mauka milta hai. Agar R2 bhi unavailable hai toh job dobara due hogi.

Ab R1 ke paas ek hi slot bacha hai. A aur B dono requests ko stale screen par slot free dikh raha hai. worker/dispatch.js mein accept ki transaction padho. Pehle conditional write mein winner capacity leta hai. Doosre write ko naya committed load milta hai. Order pehle se assigned ho toh doosra assignment bhi fail hoga. Database ek waqt par ek writer ko write karne deta hai. Tests mein last-slot case dekho.

## 5. Location aur tracking

Har rider ki last location usi row mein update hoti hai. 100 riders har 5 seconds ping karein toh average 20 writes per second. 60 seconds tak ping na aaye toh rider selection mein offline hai. Latitude index search area chhota karta hai. 3D unit coordinates se distance compare hoti hai.

Customer SSE connection kholta hai. Server pehle current snapshot bhejta hai, phir changes. Ek order ke viewers database read share karte hain. Commit par update milta hai aur miss hua signal pakadne ke liye har 5 seconds mein ek safety check hota hai. Rider pickup se pehle restaurant tak aur uske baad customer tak ka estimate hota hai. Acknowledged limitation hai ki actual roads aur traffic ka data nahi hai.

## 6. Support aur operations

worker/support.js mein question se intent classify hota hai. get_order, get_tracking, get_delay_evidence aur get_order_history authorized record se facts nikalte hain. Agar rider assigned nahi hai toh system us stage ko report karta hai. Baarish ya traffic khud se assume nahi karta. Key ho toh Gemini tool select kar sakta hai. Key missing ho ya provider fail ho toh local classifier kaam karta hai. Jawab backend banata hai.

## 7. Interview practice

- 2 min mein request ka path draw kar.
- 3 min mein duplicate order, payment replay aur illegal transition explain kar.
- 6 min mein nearest rider, timeout, race aur capacity explain kar.
- 3 min mein location writes, SSE aur ETA explain kar.
- 3 min mein demo aur failed request dikha.
- 3 min mein test results aur current limitations discuss kar.

Ek time par ek module. Pehle khud answer de, phir assistant se apna answer critique karwa.
