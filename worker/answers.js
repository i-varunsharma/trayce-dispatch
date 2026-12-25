// Prose is rendered from the same snapshot as the structured API fields.
// Keep the public order status label for English clients and PLACED receipts.
const stages={
  PAYMENT_PENDING:['We’re waiting for payment confirmation.', 'Payment confirm hona baaki hai.', 'पेमेंट की पुष्टि का इंतज़ार है।'],
  AWAITING_RESTAURANT:['Payment received. The restaurant has yet to accept your order.', 'Payment mil gayi hai. Restaurant ka confirmation baaki hai.', 'पेमेंट मिल गई है। रेस्टोरेंट की मंज़ूरी का इंतज़ार है।'],
  PREPARING:['The restaurant is preparing your food.', 'Restaurant aapka khana bana raha hai.', 'रेस्टोरेंट आपका खाना तैयार कर रहा है।'],
  AWAITING_RIDER:['Your food is ready. We’re looking for a delivery rider.', 'Aapka khana ready hai. Abhi delivery rider assign hona baaki hai.', 'आपका खाना तैयार है। अभी डिलीवरी राइडर असाइन होना बाकी है।'],
  NO_RIDER_FOUND:['Your food is ready, but no rider was found. This order needs manual help.', 'Aapka khana ready hai, lekin koi rider nahi mila. Is order ko manual help chahiye.', 'आपका खाना तैयार है, लेकिन कोई राइडर नहीं मिला। इस ऑर्डर को मैन्युअल मदद चाहिए।'],
  AWAITING_PICKUP:['A rider is assigned and pickup is pending.', 'Rider assign ho gaya hai. Pickup baaki hai.', 'राइडर असाइन हो गया है। अभी खाना उठाना बाकी है।'],
  IN_TRANSIT:['Your rider has picked up your food.', 'Rider ne aapka khana pick up kar liya hai.', 'राइडर ने आपका खाना ले लिया है।'],
  CANCELLED:['Your order was cancelled.', 'Aapka order cancel ho gaya hai.', 'आपका ऑर्डर रद्द हो गया है।'],
  DELIVERED:['Your order was delivered.', 'Aapka order deliver ho gaya hai.', 'आपका ऑर्डर डिलीवर हो गया है।']
};

function language(question) {
  if(/[\u0900-\u097f]/u.test(question)) return 2;
  return /\b(mera|meri|kab|kyu|kyun|kahan|kaha|hai|der|khana|aayega|hua|batao)\b/i.test(question)?1:0;
}

export function answer(question,status,d,tracking,intent,history,gaveUp=false) {
  const lang=language(question);
  const text=(en,mixed,hi)=>[en,mixed,hi][lang];
  const duration=seconds=>{
    const min=Math.floor(seconds/60),sec=seconds%60;
    const m=text('min','min','मिनट'),s=text('sec','sec','सेकंड');
    return [min?min+' '+m:'',sec||!min?sec+' '+s:''].filter(Boolean).join(' ');
  };
  const closed=d.stage==='CLOSED';
  const parts=[stages[closed?status:gaveUp?'NO_RIDER_FOUND':d.stage][lang]];
  if(lang===0 || status==='PLACED') parts.push('('+status+')');
  if(!closed) {
    if(d.stage==='PREPARING' && d.stage_age_seconds!=null) {
      const t=duration(d.stage_age_seconds);
      parts.push(text('Preparation time so far: '+t+'.','Khana banne mein ab tak '+t+' lage hain.','खाना बनाते हुए '+t+' हुए हैं।'));
    }
    if(d.assignment_wait_seconds!=null) {
      const t=duration(d.assignment_wait_seconds);
      if(!gaveUp) parts.push(text('The current rider search has taken '+t+'.','Rider ki talaash ko '+t+' hue hain.','राइडर की तलाश को '+t+' हुए हैं।'));
      if(intent==='delay' && d.food_ready_seconds!=null && d.food_ready_seconds>d.assignment_wait_seconds) {
        const ready=duration(d.food_ready_seconds);
        parts.push(text('Your food has been ready for '+ready+'.','Khana '+ready+' se ready hai.','खाना '+ready+' से तैयार है।'));
      }
      if(intent==='delay' && d.expired_offers>0) {
        const n=d.expired_offers;
        parts.push(text('Delivery offers that expired: '+n+'.',n+' delivery offer expire hue hain.',n+' डिलीवरी ऑफ़र की समय सीमा पूरी हो गई है।'));
      }
    }
    if(d.last_ping_age_seconds!=null) {
      const age=duration(d.last_ping_age_seconds);
      parts.push(text('The last rider update was '+age+' ago.','Rider ka last update '+age+' pehle mila tha.','राइडर का आखिरी अपडेट '+age+' पहले मिला था।'));
    }
    if(d.delay_category==='LOCATION_STALE')
      parts.push(text('The rider’s current location is unknown.','Abhi rider ki location pata nahi hai.','अभी राइडर की लोकेशन पता नहीं है।'));
    if(tracking.eta_seconds==null) {
      parts.push(text('No delivery estimate is available yet.','Delivery ka estimate abhi nahi mila hai.','अभी डिलीवरी के समय का अनुमान उपलब्ध नहीं है।'));
    } else {
      const minutes=Math.ceil(tracking.eta_seconds/60);
      if(!minutes) parts.push(text('Your rider is near the destination.','Rider destination ke paas hai.','राइडर आपकी मंज़िल के पास है।'));
      else parts.push(text('Estimated arrival in about '+minutes+' min.','Delivery mein lagbhag '+minutes+' min lag sakte hain.','डिलीवरी में लगभग '+minutes+' मिनट लग सकते हैं।'));
    }
    if(intent==='delay') {
      if(d.is_delayed===null) parts.push(text('Timing information is incomplete.','Time ki jaankari adhoori hai.','समय की जानकारी अधूरी है।'));
      else if(d.is_delayed) parts.push(text('This step needs attention. The cause is unconfirmed.','Is step mein deri ki wajah confirm nahi hui hai.','देरी का कारण अभी पता नहीं है।'));
      else if(!gaveUp) parts.push(text('This step is within its usual time limit.','Ye step abhi normal time limit mein hai.','यह चरण अभी सामान्य समय सीमा में है।'));
    }
  }
  if(history) parts.push(history.length?'Recent events, newest first: '+history.join(', ')+'.':'No events recorded.');
  return parts.join(' ');
}
