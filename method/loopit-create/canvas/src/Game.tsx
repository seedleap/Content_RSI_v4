import { useLayoutEffect, useRef, useState } from 'react'
import { useGameReady } from '@seedleap/loopit-runtime'
import type { Session } from './useSession'
import type { Head } from './presence'
import { renderScale } from './renderQuality'

// 把原型的画法放到 paint。坐标以整个画布宽高为 1，人物与昵称用同一份投影。
function paint(ctx:CanvasRenderingContext2D, x:number, y:number, own:boolean) {
  ctx.fillStyle=own?'#ffce54':'#37e1c5'
  ctx.beginPath()
  ctx.arc(x,y,16,0,Math.PI*2)
  ctx.fill()
  ctx.lineWidth=3
  ctx.strokeStyle='#fff'
  ctx.stroke()
}

export function Game({game}:{game:Session}) {
  const canvas=useRef<HTMLCanvasElement>(null)
  const current=useRef(game)
  const resume=useRef<()=>void>()
  const [ready,setReady]=useState(false)
  useGameReady({ready})
  const pending=useRef<{seat:string,seq:number}>()
  useLayoutEffect(()=>{
    current.current=game
    const sent=pending.current
    if(sent && game.canAct && game.room.me?.sessionId===sent.seat && game.view?.receipt===sent.seq){
      game.firstAction('place')
      pending.current=undefined
    }
  },[game])

  useLayoutEffect(()=>{
    const el=canvas.current!, ctx=el.getContext('2d')!
    const me={x:.25+Math.random()*.5,y:.56,z:0,yaw:0}
    let width=0,height=0,frame=0,painted=false
    const draw=(now:number)=>{
      frame=0
      const g=current.current
      const snap=g.showPlayers ? g.latest(now) : undefined
      ctx.fillStyle='#15283f'
      ctx.fillRect(0,0,width,height)
      paint(ctx,me.x*width,me.y*height,true)
      if(g.canAct)g.publishPose(me)
      const heads:Head[]=[]
      for(const p of snap?.room.players ?? []){
        const own=p.sessionId===snap?.room.me?.sessionId
        const pose=own ? me : snap?.poses?.get(p.sessionId)
        if(!pose)continue
        if(!own)paint(ctx,pose.x*width,pose.y*height,false)
        heads.push({sessionId:p.sessionId,x:pose.x,y:pose.y-24/height,foot:pose.y+24/height})
      }
      g.presence.draw(snap?.room,heads)
      if(!g.paused){
        if(!painted){ painted=true; setReady(true) }
        frame=requestAnimationFrame(draw)
      }
    }
    const resize=()=>{
      width=el.clientWidth; height=el.clientHeight
      if(!width || !height)return
      el.width=Math.round(width*renderScale()); el.height=Math.round(height*renderScale())
      ctx.setTransform(el.width/width,0,0,el.height/height,0,0)
      if(!frame)draw(performance.now())
    }
    const observer=new ResizeObserver(resize)
    observer.observe(el)
    resume.current=()=>{ if(!frame && width && height)frame=requestAnimationFrame(draw) }
    let pointer:number|undefined
    const reset=current.current.onInputReset(()=>{ pointer=undefined })
    const move=(e:PointerEvent)=>{
      if(pointer!==e.pointerId || !current.current.canMove)return
      const r=el.getBoundingClientRect()
      me.x=Math.max(0,Math.min(1,(e.clientX-r.left)/r.width))
      me.y=Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))
    }
    el.onpointerdown=e=>{
      if(pointer!==undefined || !current.current.canMove)return
      pointer=e.pointerId
      el.setPointerCapture(pointer)
      move(e)
    }
    el.onpointermove=move
    el.onpointercancel=el.onlostpointercapture=e=>{ if(e.pointerId===pointer)pointer=undefined }
    el.onpointerup=e=>{
      if(e.pointerId!==pointer)return
      move(e)
      pointer=undefined
      const g=current.current, seat=g.room.me?.sessionId
      if(!g.canAct || !seat || g.playState?.practice || g.playState?.pending)return
      const seq=(g.view?.receipt ?? 0)+1
      pending.current={seat,seq}
      g.send({type:'place',x:me.x,y:me.y,seq})
    }
    return ()=>{
      cancelAnimationFrame(frame)
      resume.current=undefined
      observer.disconnect()
      reset()
      el.onpointerdown=el.onpointermove=el.onpointerup=el.onpointercancel=el.onlostpointercapture=null
    }
  },[])
  useLayoutEffect(()=>{
    if(!game.paused)resume.current?.()
  },[game.paused])
  return <><canvas ref={canvas} data-lp-core="tap" style={{width:'100%',height:'100%',touchAction:'none'}} />
    <div data-lp-hud="top-left" /><div data-lp-hud /></>
}
