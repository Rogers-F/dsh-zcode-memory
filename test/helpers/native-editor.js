// Test-only counterparts of the Desktop trusted-frame and explicit user gesture.
// The production module consults platform-owned fields; never polyfill them in the app.
export function simulatedDesktop() {
  class SimulatedMouseEvent {constructor(document){Object.assign(this,{type:'click',isTrusted:true,target:{ownerDocument:document}});}}
  const window={location:new URL('dsh-app://app/'),document:{},dshDesktop:{protocolVersion:1,fileActions:{save(){throw Error('never create a copy');}}},MouseEvent:SimulatedMouseEvent,navigator:{userActivation:{isActive:true}}};window.top=window;
  return {environment:{window,__DSH_TRANSPORT__:{ownsHost:true}},event:new SimulatedMouseEvent(window.document)};
}
